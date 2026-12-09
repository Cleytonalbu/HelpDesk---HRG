const router = require('express').Router();
const { v4: uuid } = require('uuid');
const db   = require('../db');
const auth = require('../middleware/auth');
const multer = require('multer');
const path = require('path');
const fs   = require('fs');
const { slaDeadline } = require('../lib/sla');

const UPLOAD_DIR = path.join(__dirname, '../../uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, UPLOAD_DIR),
  filename: (_, file, cb) => cb(null, uuid() + path.extname(file.originalname)),
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

const now = () => new Date().toISOString();

// GET /api/tickets — list with optional filters
router.get('/', auth, (req, res) => {
  const q = {};
  if (req.query.status)        q.status   = req.query.status;
  if (req.query.priority)      q.priority = req.query.priority;
  if (req.query.tier)          q.tier     = req.query.tier;
  if (req.query.agent_id)      q.agent_id = req.query.agent_id;
  if (req.query.updated_since) q.updated_at = { $gt: req.query.updated_since };
  // Clients only see their own tickets
  if (req.user.userType === 'client') q.requester_email = req.user.email;
  db.tickets.find(q).sort({ created_at: -1 }).exec((err, docs) => res.json(docs || []));
});

// GET /api/tickets/client-stream — SSE for clients (only their own tickets)
router.get('/client-stream', (req, res) => {
  const jwt = require('jsonwebtoken');
  const token = req.headers.authorization?.replace('Bearer ','') || req.query.token || '';
  let clientId;
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.type !== 'client') return res.status(403).end();
    clientId = payload.id;
  } catch { return res.status(401).end(); }

  db.clients.findOne({ _id: clientId, active: true }, (err, client) => {
    if (!client) return res.status(401).end();
    const clientEmail = client.email;

    res.set({
      'Content-Type':  'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection':    'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write('event: connected\ndata: {}\n\n');

    let lastCheck = new Date().toISOString();

    const interval = setInterval(() => {
      const now = new Date().toISOString();
      const checkFrom = lastCheck;
      // Only check tickets belonging to this client that were updated since last check
      db.tickets.find({ requester_email: clientEmail, updated_at: { $gt: checkFrom } }, (err, changed) => {
        if ((changed||[]).length > 0) {
          const ticketIds = changed.map(t => t._id);
          // Check if any of the changes are new agent replies or attachments
          db.comments.find({
            ticket_id: { $in: ticketIds },
            type: { $in: ['reply', 'attachment'] },
            agent_id: { $exists: true, $ne: null },
            created_at: { $gt: checkFrom },
          }, (err2, agentActivity) => {
            const repliedIds  = new Set((agentActivity||[]).filter(c=>c.type==='reply').map(c => c.ticket_id));
            const attachedIds = new Set((agentActivity||[]).filter(c=>c.type==='attachment').map(c => c.ticket_id));
            const payload = JSON.stringify({
              updated: changed.map(t => ({
                _id: t._id, number: t.number, title: t.title,
                status: t.status, updated_at: t.updated_at,
                comments_count: (t.comments||[]).length,
                has_agent_reply: repliedIds.has(t._id),
                has_agent_attachment: attachedIds.has(t._id),
              })),
              ts: now,
            });
            res.write(`event: update\ndata: ${payload}\n\n`);
          });
        } else {
          res.write(`event: heartbeat\ndata: {"ts":"${now}"}\n\n`);
        }
        lastCheck = now;
      });
    }, 8000);

    req.on('close', () => { clearInterval(interval); res.end(); });
  });
});


router.get('/stream', (req, res) => {
  // SSE needs token via query param since EventSource/fetch-stream can't always send headers
  const jwt = require('jsonwebtoken');
  const token = req.headers.authorization?.replace('Bearer ','') || req.query.token || '';
  let agentId;
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.type === 'client') return res.status(403).end();
    agentId = payload.id;
  } catch { return res.status(401).end(); }

  res.set({
    'Content-Type':  'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection':    'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('event: connected\ndata: {}\n\n');

  let lastCheck = new Date().toISOString();
  let totalSeen = 0;
  db.tickets.count({}, (err, n) => { totalSeen = n || 0; });

  const interval = setInterval(() => {
    const now = new Date().toISOString();
    const checkFrom = lastCheck;
    db.datashow.count({ viewed_at: null }, (errD, datashowUnseen) => {
      db.datashow.find({ created_at: { $gt: checkFrom } }, (errD2, newBookings) => {
        db.tickets.find({ updated_at: { $gt: checkFrom } }, (err, changed) => {
          db.tickets.count({}, (err2, total) => {
            const newCount = total || 0;
            const hasNew   = newCount > totalSeen;
            const hasUpdate= (changed||[]).length > 0;
            if (hasNew || hasUpdate) {
              const ticketIds = (changed||[]).map(t => t._id);
              db.comments.find({
                ticket_id: { $in: ticketIds },
                type: { $in: ['reply', 'attachment'] },
                agent_id: null,
                created_at: { $gt: checkFrom },
              }, (err3, clientActivity) => {
                const repliedIds  = new Set((clientActivity||[]).filter(c=>c.type==='reply').map(c => c.ticket_id));
                const attachedIds = new Set((clientActivity||[]).filter(c=>c.type==='attachment').map(c => c.ticket_id));
                const payload = JSON.stringify({
                  new_tickets: hasNew ? newCount - totalSeen : 0,
                  total:       newCount,
                  updated:     (changed||[]).map(t => ({
                    _id: t._id, status: t.status, number: t.number, title: t.title,
                    requester_name: t.requester_name, updated_at: t.updated_at,
                    has_client_reply: repliedIds.has(t._id), has_client_attachment: attachedIds.has(t._id),
                    viewed_at: t.viewed_at || null,
                  })),
                  datashow_unseen: datashowUnseen || 0,
                  new_datashow: (newBookings||[]).map(d => ({
                    _id: d._id, date: d.date, time: d.time, location: d.location,
                    requester_name: d.requester_name, purpose: d.purpose,
                  })),
                  ts: now,
                });
                res.write(`event: update\ndata: ${payload}\n\n`);
                totalSeen = newCount;
                lastCheck = now;
              });
            } else {
              const payload = JSON.stringify({ ts: now, datashow_unseen: datashowUnseen || 0 });
              res.write(`event: heartbeat\ndata: ${payload}\n\n`);
              lastCheck = now;
            }
          });
        });
      });
    });
  }, 8000);

  req.on('close', () => { clearInterval(interval); res.end(); });
});

// GET /api/tickets/stats
router.get('/stats', auth, (req, res) => {
  const q = req.user.userType === 'client' ? { requester_email: req.user.email } : {};
  db.tickets.find(q, (err, all) => {
    const today = new Date().toISOString().slice(0,10);
    res.json({
      total:     all.length,
      open:      all.filter(t=>t.status==='open').length,
      progress:  all.filter(t=>t.status==='progress').length,
      waiting:   all.filter(t=>t.status==='waiting').length,
      resolved:  all.filter(t=>t.status==='resolved').length,
      closed:    all.filter(t=>t.status==='closed').length,
      escalated: all.filter(t=>t.status==='escalated').length,
      breached:  all.filter(t=>t.sla_breached).length,
      resolvedToday: all.filter(t=>t.resolved_at&&t.resolved_at.startsWith(today)).length,
    });
  });
});

// GET /api/tickets/:id
router.get('/:id', auth, (req, res) => {
  db.tickets.findOne({ _id: req.params.id }, (err, ticket) => {
    if (!ticket) return res.status(404).json({ error: 'Ticket nao encontrado' });

    const respond = (t) => {
      db.comments.find({ ticket_id: t._id }).sort({ created_at: 1 }).exec((err, comments) => {
        db.attachments.find({ ticket_id: t._id }, (err, attachments) => {
          res.json({ ...t, comments: comments||[], attachments: attachments||[] });
        });
      });
    };

    if (req.user.userType === 'client') {
      // Client opened the ticket — record when, so agents can see "seen" status on their replies.
      // Doesn't bump updated_at (that would spam agents with false "ticket updated" notifications).
      const client_viewed_at = now();
      db.tickets.update({ _id: ticket._id }, { $set: { client_viewed_at } }, {}, () => {
        respond({ ...ticket, client_viewed_at });
      });
    } else if (!ticket.viewed_at) {
      // First time an agent opens this ticket — clear the "Novo" badge for everyone
      const viewed_at = now();
      db.tickets.update({ _id: ticket._id }, { $set: { viewed_at, updated_at: viewed_at } }, {}, () => {
        respond({ ...ticket, viewed_at, updated_at: viewed_at });
      });
    } else {
      respond(ticket);
    }
  });
});

// POST /api/tickets
router.post('/', auth, (req, res) => {
  const { title, description, priority, category, channel,
          requester_name, requester_email, requester_dept, asset_id } = req.body;
  if (!title || !description || !requester_name || !requester_email)
    return res.status(400).json({ error: 'Campos obrigatorios: title, description, requester_name, requester_email' });
  const prio = priority || 'medium';
  const created = now();
  const tier = prio === 'critical' ? 'N2' : 'N1';
  db.tickets.count({}, (err, count) => {
    const ticket = {
      _id: uuid(), number: 1000 + count + 1, title, description,
      status: 'open', priority: prio, category: category || 'outros',
      channel: channel || 'portal', tier,
      requester_name, requester_email,
      requester_dept: requester_dept || '',
      agent_id: null, asset_id: asset_id || null, viewed_at: null, client_viewed_at: null,
      sla_response_deadline: slaDeadline(prio, created, 0),
      sla_resolve_deadline:  slaDeadline(prio, created, 1),
      sla_breached: false, resolved_at: null, closed_at: null,
      first_response_at: null, reopened_count: 0,
      sla_paused_at: null, sla_paused_ms: 0,
      created_at: created, updated_at: created,
    };
    db.tickets.insert(ticket, (err, doc) => {
      if (err) return res.status(500).json({ error: 'Erro ao criar ticket' });
      db.comments.insert({ _id:uuid(), ticket_id:doc._id, agent_id:null, author_name:'Sistema',
        body:`Chamado #${doc.number} aberto via ${doc.channel}. Prioridade: ${prio}. Nivel: ${tier}.`,
        type:'system', created_at:now() });
      res.status(201).json(doc);
    });
  });
});

// PATCH /api/tickets/:id
router.patch('/:id', auth, (req, res) => {
  const allowed = ['status','priority','tier','agent_id','asset_id','title','description','category','requester_dept'];
  db.tickets.findOne({ _id: req.params.id }, (errFind, existing) => {
    if (!existing) return res.status(404).json({ error: 'Nao encontrado' });
    const ts = now();
    const update = { updated_at: ts };
    allowed.forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
    if (update.status === 'resolved' && !update.resolved_at) update.resolved_at = ts;
    if (update.status === 'closed')   update.closed_at = ts;
    // Reabertura: volta de resolvido/fechado para um status ativo — conta pra taxa de reabertura do relatório
    const isReopen = update.status && ['open','progress','waiting','escalated'].includes(update.status)
      && ['resolved','closed'].includes(existing.status);
    if (isReopen) update.reopened_count = (existing.reopened_count||0) + 1;
    // Pausa o relogio do SLA enquanto o chamado fica "Aguardando" — some o tempo de espera
    // da contagem de violacao, ja que nesse status o agente depende de retorno do cliente.
    if (update.status === 'waiting' && existing.status !== 'waiting') {
      update.sla_paused_at = ts;
    } else if (existing.status === 'waiting' && update.status && update.status !== 'waiting') {
      const pausedSince = existing.sla_paused_at ? new Date(existing.sla_paused_at).getTime() : new Date(ts).getTime();
      update.sla_paused_ms = (existing.sla_paused_ms||0) + Math.max(0, new Date(ts).getTime() - pausedSince);
      update.sla_paused_at = null;
    }
    db.tickets.update({ _id: req.params.id }, { $set: update }, {}, (err, n) => {
      if (!n) return res.status(404).json({ error: 'Nao encontrado' });
      if (req.body.agent_id) {
        db.agents.findOne({ _id: req.body.agent_id }, (err, ag) => {
          if (!ag) return;
          const tierPart = req.body.tier ? ` (${req.body.tier})` : '';
          const selfAssign = req.user._id === ag._id;
          db.comments.insert({ _id:uuid(), ticket_id:req.params.id,
            agent_id:req.user._id, author_name:req.user.name,
            body: selfAssign
              ? `Chamado atribuído a ${ag.name}${tierPart}.`
              : `Chamado atribuído a ${ag.name}${tierPart} por ${req.user.name}.`,
            type:'system', created_at:now() });
        });
      }
      if (isReopen) {
        db.comments.insert({ _id:uuid(), ticket_id:req.params.id,
          agent_id:req.user._id, author_name:req.user.name,
          body: `🔁 Chamado reaberto por ${req.user.name}.`,
          type:'system', created_at:now() });
      }
      res.json({ message: 'Atualizado' });
    });
  });
});

// DELETE /api/tickets/:id — agents only
router.delete('/:id', auth, (req, res) => {
  if (req.user.userType === 'client') return res.status(403).json({ error: 'Acesso negado' });
  db.tickets.remove({ _id: req.params.id }, {}, (err, n) => {
    if (!n) return res.status(404).json({ error: 'Não encontrado' });
    db.comments.remove({ ticket_id: req.params.id }, { multi: true }, () => {});
    db.attachments.remove({ ticket_id: req.params.id }, { multi: true }, () => {});
    res.json({ message: 'Chamado excluído' });
  });
});

// POST /api/tickets/:id/comments
router.post('/:id/comments', auth, (req, res) => {
  const { body, type } = req.body;
  if (!body) return res.status(400).json({ error: 'body obrigatorio' });
  const isAgent = req.user.userType !== 'client';
  const comment = { _id:uuid(), ticket_id:req.params.id,
    agent_id: isAgent ? req.user._id : null, client_id: isAgent ? null : req.user._id,
    author_name:req.user.name,
    body, type:type||'reply', created_at:now() };
  db.tickets.update({ _id: req.params.id }, { $set: { updated_at: now() } }, {});
  // Marca o tempo da 1a resposta do agente (so a primeira vez) para o relatorio de TMR
  if (isAgent) db.tickets.update({ _id: req.params.id, $or:[{first_response_at:null},{first_response_at:{$exists:false}}] }, { $set: { first_response_at: now() } }, {});
  db.comments.insert(comment, (err, doc) => res.status(201).json(doc));
});

// POST /api/tickets/:id/attachments
router.post('/:id/attachments', auth, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Arquivo nao enviado' });
  db.tickets.findOne({ _id: req.params.id }, (err, ticket) => {
    if (!ticket) { fs.unlink(req.file.path, () => {}); return res.status(404).json({ error: 'Ticket nao encontrado' }); }
    if (req.user.userType === 'client' && ticket.requester_email !== req.user.email) {
      fs.unlink(req.file.path, () => {});
      return res.status(403).json({ error: 'Acesso negado' });
    }
    const isAgent = req.user.userType !== 'client';
    const insertAttachment = (commentId) => {
      const att = { _id:uuid(), ticket_id:req.params.id, comment_id:commentId,
        filename:req.file.filename, original_name:req.file.originalname,
        mimetype:req.file.mimetype, size_bytes:req.file.size, created_at:now() };
      db.attachments.insert(att, (err2, doc) => {
        db.tickets.update({ _id: req.params.id }, { $set: { updated_at: now() } }, {});
        if (isAgent) db.tickets.update({ _id: req.params.id, $or:[{first_response_at:null},{first_response_at:{$exists:false}}] }, { $set: { first_response_at: now() } }, {});
        res.status(201).json(doc);
      });
    };
    const requestedCommentId = req.body.comment_id || null;
    if (requestedCommentId) {
      // Anexo enviado junto com uma resposta/nota de texto — só pendura o arquivo nela
      // (comment_id), sem criar outra linha na timeline pra nao duplicar a mensagem.
      db.comments.findOne({ _id: requestedCommentId, ticket_id: req.params.id }, (e, c) => {
        insertAttachment(c ? requestedCommentId : null);
      });
    } else {
      // Anexo avulso (sem texto) — cria a propria mensagem de sistema pra aparecer na
      // timeline e ja vincula o anexo a ela, pra exibir a pre-visualizacao na mesma bolha.
      const commentId = uuid();
      db.comments.insert({ _id:commentId, ticket_id:req.params.id,
        agent_id: isAgent ? req.user._id : null, client_id: isAgent ? null : req.user._id,
        author_name:req.user.name,
        body: `📎 Anexou um arquivo: ${req.file.originalname}`, type:'attachment', created_at:now() },
        () => insertAttachment(commentId));
    }
  });
});

// Mensagens só podem ser editadas/excluídas por quem escreveu, e só por um tempo curto
// depois de enviadas — evita reescrever histórico de conversa já lido pela outra parte.
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const EDITABLE_COMMENT_TYPES = ['reply', 'note', 'attachment'];

function findOwnedEditableComment(req, callback) {
  db.comments.findOne({ _id: req.params.commentId, ticket_id: req.params.id }, (err, c) => {
    if (!c) return callback({ status: 404, error: 'Mensagem nao encontrada' });
    if (!EDITABLE_COMMENT_TYPES.includes(c.type)) return callback({ status: 403, error: 'Esta mensagem nao pode ser alterada' });
    const isAgent = req.user.userType !== 'client';
    const isOwner = isAgent ? c.agent_id === req.user._id : c.client_id === req.user._id;
    if (!isOwner) return callback({ status: 403, error: 'Voce so pode alterar suas proprias mensagens' });
    if (Date.now() - new Date(c.created_at).getTime() > EDIT_WINDOW_MS)
      return callback({ status: 403, error: 'O tempo para editar ou excluir essa mensagem expirou' });
    callback(null, c);
  });
}

// PATCH /api/tickets/:id/comments/:commentId — editar o texto de uma mensagem propria, recente
router.patch('/:id/comments/:commentId', auth, (req, res) => {
  const body = (req.body.body || '').trim();
  if (!body) return res.status(400).json({ error: 'body obrigatorio' });
  findOwnedEditableComment(req, (fail, c) => {
    if (fail) return res.status(fail.status).json({ error: fail.error });
    if (c.type === 'attachment') return res.status(403).json({ error: 'Mensagens de anexo nao tem texto para editar' });
    const edited_at = now();
    db.comments.update({ _id: c._id }, { $set: { body, edited_at } }, {}, (err, n) => {
      if (!n) return res.status(404).json({ error: 'Mensagem nao encontrada' });
      res.json({ message: 'Atualizado', body, edited_at });
    });
  });
});

// DELETE /api/tickets/:id/comments/:commentId — excluir uma mensagem propria, recente
router.delete('/:id/comments/:commentId', auth, (req, res) => {
  findOwnedEditableComment(req, (fail, c) => {
    if (fail) return res.status(fail.status).json({ error: fail.error });
    db.attachments.find({ comment_id: c._id }, (err, atts) => {
      (atts||[]).forEach(a => fs.unlink(path.join(UPLOAD_DIR, a.filename), () => {}));
      db.attachments.remove({ comment_id: c._id }, { multi: true }, () => {
        db.comments.remove({ _id: c._id }, {}, () => {
          res.json({ message: 'Excluido' });
        });
      });
    });
  });
});

router.get('/:id/attachments/:filename', auth, (req, res) => {
  db.tickets.findOne({ _id: req.params.id }, (err, ticket) => {
    if (!ticket) return res.status(404).end();
    if (req.user.userType === 'client' && ticket.requester_email !== req.user.email) return res.status(403).end();
    res.sendFile(path.join(UPLOAD_DIR, req.params.filename));
  });
});

module.exports = router;
