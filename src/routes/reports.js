const router = require('express').Router();
const db   = require('../db');
const auth = require('../middleware/auth');
const { slaStatusOf } = require('../lib/sla');

// Helper: filter tickets by date range
const filterByPeriod = (tickets, from, to) => {
  if (!from && !to) return tickets;
  return tickets.filter(t => {
    const d = t.created_at.slice(0, 10);
    if (from && d < from) return false;
    if (to   && d > to)   return false;
    return true;
  });
};

// Helper: resolve a period/from/to query into concrete dateFrom/dateTo bounds
const resolvePeriod = ({ from, to, period }) => {
  const now = new Date();
  let dateFrom = from, dateTo = to;
  if (period) {
    const y = now.getFullYear(), m = now.getMonth();
    if (period === 'current_month') {
      dateFrom = new Date(y, m, 1).toISOString().slice(0,10);
      dateTo   = new Date(y, m+1, 0).toISOString().slice(0,10);
    } else if (period === 'last_month') {
      dateFrom = new Date(y, m-1, 1).toISOString().slice(0,10);
      dateTo   = new Date(y, m, 0).toISOString().slice(0,10);
    } else if (period === 'last_7') {
      dateFrom = new Date(now - 7*86400000).toISOString().slice(0,10);
      dateTo   = now.toISOString().slice(0,10);
    } else if (period === 'last_30') {
      dateFrom = new Date(now - 30*86400000).toISOString().slice(0,10);
      dateTo   = now.toISOString().slice(0,10);
    }
  }
  return { dateFrom, dateTo };
};

// GET /api/reports/dashboard — main dashboard KPIs + charts
router.get('/dashboard', auth, (req, res) => {
  db.tickets.find({}, (err, all) => {
    const now   = new Date();
    const today = now.toISOString().slice(0, 10);
    const byStatus={}, byPriority={}, byCategory={}, byChannel={}, byAgent={};
    let breached=0, resolvedToday=0;
    let totalResolveMs = 0, resolvedCount = 0;

    all.forEach(t => {
      byStatus[t.status]     = (byStatus[t.status]||0)+1;
      byPriority[t.priority] = (byPriority[t.priority]||0)+1;
      byCategory[t.category] = (byCategory[t.category]||0)+1;
      byChannel[t.channel]   = (byChannel[t.channel]||0)+1;
      if (t.agent_id) byAgent[t.agent_id]=(byAgent[t.agent_id]||0)+1;
      if (slaStatusOf(t).breached) breached++;
      if (t.resolved_at && t.resolved_at.startsWith(today)) resolvedToday++;
      if (t.resolved_at) {
        totalResolveMs += new Date(t.resolved_at) - new Date(t.created_at);
        resolvedCount++;
      }
    });

    const avgResolveHours = resolvedCount > 0
      ? Math.round((totalResolveMs / resolvedCount / 3600000) * 10) / 10 : 0;

    // Daily last 7 days
    const daily = {};
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now - i*86400000).toISOString().slice(0, 10);
      daily[d] = { opened:0, resolved:0 };
    }
    all.forEach(t => {
      const d = t.created_at.slice(0, 10); if (daily[d]) daily[d].opened++;
      if (t.resolved_at) { const dr = t.resolved_at.slice(0,10); if(daily[dr]) daily[dr].resolved++; }
    });

    // SLA %
    const slaOk = all.filter(t => !slaStatusOf(t).breached).length;
    const slaPct = all.length > 0 ? Math.round((slaOk/all.length)*100) : 100;

    // Last 10 tickets
    const lastTickets = [...all].sort((a,b)=>new Date(b.created_at)-new Date(a.created_at)).slice(0,10);

    res.json({
      totals: { all:all.length, ...byStatus, breached, resolvedToday, avgResolveHours, slaPct },
      byPriority, byCategory, byChannel, byAgent,
      daily: Object.entries(daily).map(([date,v])=>({date,...v})),
      lastTickets,
    });
  });
});

// GET /api/reports/tickets — filtered ticket list for reports
// ?from=YYYY-MM-DD&to=YYYY-MM-DD&period=current_month|last_month|last_7|last_30
router.get('/tickets', auth, (req, res) => {
  const { from, to, period, status, priority, category } = req.query;
  const { dateFrom, dateTo } = resolvePeriod({ from, to, period });

  const q = {};
  if (status)   q.status   = status;
  if (priority) q.priority = priority;
  if (category) q.category = category;

  db.tickets.find(q).sort({ created_at: -1 }).exec((err, all) => {
    const filtered = filterByPeriod(all, dateFrom, dateTo);

    // Dados que ignoram o filtro de periodo/status/etc — sempre olham pra base inteira
    db.tickets.find({}, (errAll, everyTicket) => {
    const allTicketsEver = everyTicket || [];
    const allTimeTotal = allTicketsEver.length;

    // Aging do backlog — chamados em aberto agora, por tempo decorrido desde a criacao
    const backlogAging = { '0-1d':0, '1-3d':0, '3-7d':0, '7d+':0 };
    const nowMs = Date.now();
    allTicketsEver.forEach(t => {
      if (!['open','progress','waiting','escalated'].includes(t.status)) return;
      const ageDays = (nowMs - new Date(t.created_at).getTime()) / 86400000;
      if (ageDays <= 1) backlogAging['0-1d']++;
      else if (ageDays <= 3) backlogAging['1-3d']++;
      else if (ageDays <= 7) backlogAging['3-7d']++;
      else backlogAging['7d+']++;
    });

    // Evolucao mensal — ultimos 6 meses, abertos vs resolvidos (visao geral, nao so do periodo escolhido)
    const monthKey = iso => iso.slice(0,7);
    const monthly = {};
    const nowD = new Date();
    for (let i=5;i>=0;i--) {
      const d = new Date(nowD.getFullYear(), nowD.getMonth()-i, 1);
      monthly[monthKey(d.toISOString())] = { opened:0, resolved:0 };
    }
    allTicketsEver.forEach(t => {
      const mk = monthKey(t.created_at);
      if (monthly[mk]) monthly[mk].opened++;
      if (t.resolved_at) { const rmk = monthKey(t.resolved_at); if (monthly[rmk]) monthly[rmk].resolved++; }
    });
    const monthlyTrend = Object.entries(monthly).map(([month,v]) => ({ month, ...v }));

    // Aggregations on filtered set
    const byCategory={}, byPriority={}, byStatus={}, byUser={}, byDept={}, byAsset={};
    const incidentMap = {};
    const byWeekday = {0:0,1:0,2:0,3:0,4:0,5:0,6:0};
    const byHour = {}; for (let h=0;h<24;h++) byHour[h]=0;
    const slaByPriorityRaw = { critical:{total:0,breached:0}, high:{total:0,breached:0}, medium:{total:0,breached:0}, low:{total:0,breached:0} };
    let breached=0, resolved=0;
    let totalResolveMs=0, resolvedCount=0;
    let totalResponseMs=0, responseCount=0;
    let reopenedCount=0, resolvedOrClosedCount=0;

    filtered.forEach(t => {
      byCategory[t.category] = (byCategory[t.category]||0)+1;
      byPriority[t.priority] = (byPriority[t.priority]||0)+1;
      byStatus[t.status]     = (byStatus[t.status]||0)+1;

      const dt = new Date(t.created_at);
      byWeekday[dt.getDay()]++;
      byHour[dt.getHours()]++;

      if (t.asset_id) byAsset[t.asset_id] = (byAsset[t.asset_id]||0)+1;

      // By user
      const userKey = t.requester_email || t.requester_name;
      if (!byUser[userKey]) byUser[userKey] = { name:t.requester_name, email:t.requester_email, count:0 };
      byUser[userKey].count++;

      // By dept — lookup from requester info or fallback
      const dept = t.requester_dept || 'Sem setor';
      byDept[dept] = (byDept[dept]||0)+1;

      // Incident frequency (title similarity bucket — use category+title prefix)
      const incident = `${t.category}:${t.title.slice(0,30).toLowerCase()}`;
      if (!incidentMap[incident]) incidentMap[incident] = { title:t.title, category:t.category, count:0 };
      incidentMap[incident].count++;

      const tBreached = slaStatusOf(t).breached;
      if (tBreached) breached++;
      if (slaByPriorityRaw[t.priority]) {
        slaByPriorityRaw[t.priority].total++;
        if (tBreached) slaByPriorityRaw[t.priority].breached++;
      }
      if (t.resolved_at) { resolved++; totalResolveMs += new Date(t.resolved_at)-new Date(t.created_at); resolvedCount++; }
      if (t.first_response_at) { totalResponseMs += new Date(t.first_response_at)-new Date(t.created_at); responseCount++; }
      if (['resolved','closed'].includes(t.status)) resolvedOrClosedCount++;
      if (t.reopened_count) reopenedCount++;
    });

    const avgFirstResponseHours = responseCount > 0
      ? Math.round((totalResponseMs/responseCount/3600000)*10)/10 : 0;
    const reopenRate = resolvedOrClosedCount > 0
      ? Math.round((reopenedCount/resolvedOrClosedCount)*100) : 0;

    const slaByPriority = {};
    Object.entries(slaByPriorityRaw).forEach(([k,v]) => {
      slaByPriority[k] = { total:v.total, pct: v.total>0 ? Math.round(((v.total-v.breached)/v.total)*100) : 100 };
    });

    // Enrich tickets with dept from clients collection + resolve nomes de ativos
    db.clients.find({}, (err2, clients) => {
      db.assets.find({}, (err3, assets) => {
      const clientByEmail = {};
      (clients||[]).forEach(c => clientByEmail[c.email] = c);
      const assetById = {};
      (assets||[]).forEach(a => assetById[a._id] = a);

      const enriched = filtered.map(t => {
        const c = clientByEmail[t.requester_email];
        return { ...t, requester_dept: c ? (c.department||'Sem setor') : (t.requester_dept||'Sem setor') };
      });

      // Rebuild byDept with enriched data
      const byDeptFinal = {};
      enriched.forEach(t => {
        const dept = t.requester_dept || 'Sem setor';
        byDeptFinal[dept] = (byDeptFinal[dept]||0)+1;
      });

      const avgResolveHours = resolvedCount > 0
        ? Math.round((totalResolveMs/resolvedCount/3600000)*10)/10 : 0;
      const slaPct = filtered.length > 0 ? Math.round(((filtered.length-breached)/filtered.length)*100) : 100;

      const topIncidents = Object.values(incidentMap)
        .sort((a,b)=>b.count-a.count).slice(0,10);
      const topUsers = Object.values(byUser)
        .sort((a,b)=>b.count-a.count).slice(0,10);
      const topAssets = Object.entries(byAsset)
        .map(([assetId,count]) => {
          const a = assetById[assetId];
          return { asset_id:assetId, code:a?a.code:'?', name:a?a.name:'Ativo removido', type:a?a.type:'', count };
        })
        .sort((a,b)=>b.count-a.count).slice(0,10);

      res.json({
        period: { from: dateFrom, to: dateTo },
        total: filtered.length, resolved, breached, avgResolveHours, slaPct,
        allTimeTotal,
        avgFirstResponseHours, reopenRate, reopenedCount,
        slaByPriority, byWeekday, byHour,
        backlogAging, monthlyTrend,
        byCategory, byPriority, byStatus,
        byUser: topUsers,
        byDept: byDeptFinal,
        topIncidents,
        topAssets,
        tickets: enriched,
      });
      });
    });
    });
  });
});

// GET /api/reports/sla
router.get('/sla', auth, (req, res) => {
  db.tickets.find({ status:{$in:['open','progress','waiting','escalated']} }, (err, open) => {
    const enriched = (open||[]).map(t => {
      const { remainingMinutes } = slaStatusOf(t);
      // Em "Aguardando" o relogio do SLA fica pausado — nao faz sentido marcar como violado/em risco
      const sla_status = t.status === 'waiting' ? 'paused' : (remainingMinutes<0?'breached':remainingMinutes<60?'risk':'ok');
      return { ...t, sla_remaining_minutes:remainingMinutes, sla_status };
    });
    res.json(enriched.sort((a,b)=>a.sla_remaining_minutes-b.sla_remaining_minutes));
  });
});

// GET /api/reports/agents
// ?from=YYYY-MM-DD&to=YYYY-MM-DD&period=current_month|last_month|last_7|last_30 (omit for all-time)
router.get('/agents', auth, (req, res) => {
  const { from, to, period } = req.query;
  const { dateFrom, dateTo } = resolvePeriod({ from, to, period });

  db.agents.find({ active:true }, (err, agents) => {
    db.tickets.find({}, (err, tickets) => {
      const filtered = filterByPeriod(tickets||[], dateFrom, dateTo);
      res.json((agents||[]).map(agent => {
        const mine = filtered.filter(t=>t.agent_id===agent._id);
        return { agent_id:agent._id, name:agent.name, role:agent.role, color:agent.color,
          total:mine.length,
          open:mine.filter(t=>['open','progress','waiting'].includes(t.status)).length,
          resolved:mine.filter(t=>t.resolved_at).length };
      }));
    });
  });
});

// GET /api/reports/tv — optimized payload for TV dashboard (no auth — public display)
router.get('/tv', (req, res) => {
  db.tickets.find({}, (err, all) => {
    if (!all) return res.json({});
    const now = new Date();
    const today = now.toISOString().slice(0,10);
    const open = all.filter(t=>['open','progress','waiting','escalated'].includes(t.status));
    const resolved = all.filter(t=>t.resolved_at);
    const resolvedToday = all.filter(t=>t.resolved_at&&t.resolved_at.startsWith(today));
    const breached = all.filter(t=>slaStatusOf(t).breached);

    let totalMs=0, cnt=0;
    resolved.forEach(t=>{ totalMs+=new Date(t.resolved_at)-new Date(t.created_at); cnt++; });
    const avgH = cnt>0 ? Math.round((totalMs/cnt/3600000)*10)/10 : 0;

    const byCategory={}, byPriority={};
    all.forEach(t=>{
      byCategory[t.category]=(byCategory[t.category]||0)+1;
      byPriority[t.priority]=(byPriority[t.priority]||0)+1;
    });

    // SLA by priority
    const slaByPriority = {};
    ['critical','high','medium','low'].forEach(p => {
      const pt = all.filter(t=>t.priority===p);
      const ptOk = pt.filter(t=>!slaStatusOf(t).breached);
      slaByPriority[p] = pt.length ? Math.round((ptOk.length/pt.length)*100) : 100;
    });

    // Last 8 tickets
    const lastTickets = [...all].sort((a,b)=>new Date(b.created_at)-new Date(a.created_at)).slice(0,8);

    // Weekly volume
    const daily = {};
    for (let i=6;i>=0;i--) {
      const d = new Date(now-i*86400000).toISOString().slice(0,10);
      daily[d]={opened:0,resolved:0};
    }
    all.forEach(t=>{
      const d=t.created_at.slice(0,10); if(daily[d]) daily[d].opened++;
      if(t.resolved_at){const dr=t.resolved_at.slice(0,10);if(daily[dr])daily[dr].resolved++;}
    });

    const slaPct = all.length ? Math.round(((all.length-breached.length)/all.length)*100) : 100;

    res.json({
      ts: now.toISOString(),
      totals: { all:all.length, open:open.length, resolved:resolved.length,
        resolvedToday:resolvedToday.length, breached:breached.length,
        avgResolveHours:avgH, slaPct },
      byCategory, byPriority, slaByPriority,
      daily: Object.entries(daily).map(([date,v])=>({date,...v})),
      lastTickets,
    });
  });
});

module.exports = router;
