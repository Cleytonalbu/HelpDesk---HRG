// SLA por prioridade: [resposta, resolucao] em horas
const SLA_HOURS = { critical:[0.5,2], high:[1,4], medium:[4,8], low:[8,24] };

const slaDeadline = (prio, created, idx) =>
  new Date(new Date(created).getTime() + SLA_HOURS[prio][idx]*3600000).toISOString();

// Tempo total (ms) que o chamado ja passou com o relogio do SLA pausado (status "waiting"),
// contando tambem a pausa em andamento ate o instante atMs.
const pausedMsAt = (ticket, atMs) => {
  let ms = ticket.sla_paused_ms || 0;
  if (ticket.sla_paused_at) {
    ms += Math.max(0, atMs - new Date(ticket.sla_paused_at).getTime());
  }
  return ms;
};

// Status do SLA de resolucao de um chamado, considerando o tempo pausado.
// Chamados resolvidos/fechados sao avaliados no momento da resolucao; os demais, em nowMs.
const slaStatusOf = (ticket, nowMs = Date.now()) => {
  const compareAtMs = ticket.resolved_at ? new Date(ticket.resolved_at).getTime() : nowMs;
  const paused = pausedMsAt(ticket, compareAtMs);
  const deadlineMs = new Date(ticket.sla_resolve_deadline).getTime() + paused;
  const remainingMinutes = Math.round((deadlineMs - compareAtMs) / 60000);
  return { deadlineMs, remainingMinutes, breached: remainingMinutes < 0 };
};

module.exports = { SLA_HOURS, slaDeadline, pausedMsAt, slaStatusOf };
