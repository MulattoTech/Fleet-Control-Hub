'use strict';

(() => {
  const element = id => document.getElementById(id);
  const set = (id, value) => { element(id).textContent = value; };
  let running = false;

  function badge(id, label, tone = '') {
    const node = element(id);
    node.textContent = label;
    node.className = 'badge' + (tone ? ' ' + tone : '');
  }

  function rows(id, values, empty, columns = 5) {
    const target = element(id), fragment = document.createDocumentFragment();
    for (const valuesForRow of values) {
      const row = document.createElement('tr');
      for (const value of valuesForRow) {
        const cell = document.createElement('td');
        cell.textContent = value ?? '—';
        row.append(cell);
      }
      fragment.append(row);
    }
    if (!values.length) {
      const row = document.createElement('tr'), cell = document.createElement('td');
      cell.colSpan = columns;
      cell.className = 'empty';
      cell.textContent = empty;
      row.append(cell);
      fragment.append(row);
    }
    target.replaceChildren(fragment);
  }

  function observedTime(value) {
    const date = new Date(value || '');
    return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'unknown';
  }

  function render(payload) {
    const stale = payload.available !== true;
    const status = stale ? payload.lastKnown : payload;
    const notice = element('notice');
    if (stale) {
      notice.className = 'notice error';
      notice.textContent = status
        ? 'Current bridge telemetry is unavailable. The observations below are the last known state; no worker action has been requested.'
        : 'Current bridge telemetry is unavailable. Source activity, target activity, and qualification cannot be assessed.';
    } else {
      notice.className = 'notice' + (status.source.available ? '' : ' warn');
      notice.textContent = status.source.available
        ? 'Bridge telemetry is available. Full fleet cutover remains subject to qualification and explicit approval.'
        : 'The bridge is available, but source telemetry is unavailable. Source session counts are not being reported as zero.';
    }
    if (!status) {
      badge('source-state', 'Unavailable', 'offline');
      badge('target-state', 'Unknown', 'offline');
      set('source-detail', 'A current source observation is not available.');
      set('target-detail', 'A current Orca observation is not available.');
      set('source-count', '—');
      set('reserved-count', '— / 2');
      set('execution-state', 'Not assessed');
      set('migration-state', 'Not assessed');
      set('ownership-state', 'Unknown');
      set('freshness', 'Latest read attempt: ' + observedTime(payload.observedAt) + '.');
      return;
    }
    const prefix = stale ? 'Last known: ' : '';
    badge('source-state', prefix + (status.source.available ? 'Available' : 'Unavailable'), stale ? 'hold' : status.source.available ? 'ok' : 'offline');
    badge('target-state', prefix + (status.target.available ? 'Available' : 'Unavailable'), stale ? 'hold' : status.target.available ? 'ok' : 'offline');
    set('source-detail', status.source.available
      ? [status.source.id, status.source.campaignMode ? 'Campaign: ' + status.source.campaignMode : null, status.source.port ? 'Port ' + status.source.port : null].filter(Boolean).join(' · ')
      : 'Source activity is unavailable; session counts are withheld.');
    set('target-detail', status.target.available ? ['Version ' + (status.target.version || 'unknown'), status.target.runtimeId ? 'Runtime ' + status.target.runtimeId : null].filter(Boolean).join(' · ') : 'The target runtime is not currently available.');
    set('source-count', status.source.sessionCount ?? '—');
    set('reserved-count', (status.ownership.lifetimeWorkers ?? '—') + ' / ' + (status.policy.pilotLimit ?? '—'));
    set('model-policy', 'Requested policy: ' + [status.policy.model || 'Model unknown', status.policy.effort || 'Reasoning unknown', status.policy.fast === false ? 'Fast off' : status.policy.fast === true ? 'Fast on' : 'Fast setting unknown'].join(' · '));

    const chips = document.createDocumentFragment();
    for (const [name, count] of Object.entries(status.source.counts || {})) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = name + ': ' + count;
      chips.append(chip);
    }
    element('source-counts').replaceChildren(chips);

    const execution = status.pilot.executionQualified === true;
    set('execution-state', execution ? 'Qualified' : status.pilot.status === 'NOT_STARTED' ? 'Not started' : 'Not yet qualified');
    element('execution-state').className = execution && !stale ? 'ok' : 'hold';
    set('execution-detail', execution
      ? 'Stored evidence passed the isolated execution gate. Native session migration has a separate gate; refreshing this page does not re-run verification.'
      : 'The bridge has not reported completed two-worker execution qualification.');

    const migration = status.pilot.migrationContinuityQualified === true && ['VERIFIED', 'QUALIFIED'].includes(status.migrationContinuity.status);
    set('migration-state', migration ? 'Qualified' : status.migrationContinuity.status === 'HOLD' ? 'Held' : 'Not yet qualified');
    element('migration-state').className = migration && !stale ? 'ok' : 'hold';
    set('migration-detail', migration ? 'Native session continuity and source exclusion have reported qualification.' : 'Source exclusion and native session continuity must both be verified before existing workers transfer.');

    const held = status.ownership.heldOperations || 0;
    set('ownership-state', held ? 'Hold active' : status.ownership.activeClaims ? 'Pilot resources reserved' : 'No transfer recorded');
    element('ownership-state').className = held ? 'hold' : '';
    set('ownership-detail', held
      ? held + ' operation(s) remain held. Expiration does not transfer ownership.'
      : (status.ownership.activeClaims || 0) + ' resource claim(s). Lifetime pilot reservations remain counted after rollback.');
    set('hold-count', held + ' held');
    badge('cutover-state', status.policy.fullCutoverEnabled ? 'Review cutover policy' : 'Full cutover held', 'hold');
    badge('pilot-state', status.pilot.status, execution && !stale ? 'ok' : 'hold');

    const reasons = document.createDocumentFragment();
    const details = status.migrationContinuity.reasons.length ? status.migrationContinuity.reasons : ['No additional conditions were returned. The qualification status above remains authoritative.'];
    for (const reason of details) {
      const item = document.createElement('li');
      item.textContent = reason;
      reasons.append(item);
    }
    element('migration-reasons').replaceChildren(reasons);
    set('verification-freshness', 'Stored pilot journal: ' + observedTime(status.pilot.updatedAt) + ' · Last evidence check: ' + observedTime(status.pilot.evidenceObservedAt) + '. Worker settings are native observations, separate from the requested policy.');
    rows('pilot-workers', status.pilot.workers.map(worker => [worker.id, worker.status, worker.model, worker.effort, worker.fast === false ? 'Off' : worker.fast === true ? 'On' : 'Unknown', observedTime(worker.observedAt)]), 'No pilot worker evidence has been returned.', 6);
    rows('operations', status.ownership.operations.map(operation => [operation.operationId, operation.kind, operation.phase, operation.status, operation.errorCode || '—']), 'No ownership operations have been recorded.');
    set('freshness', (stale ? 'Last known fleet telemetry: ' : 'Fleet telemetry observed: ') + observedTime(status.observedAt) + ' · Fetched: ' + observedTime(status.fetchedAt) + (stale ? ' · STALE' : ' · Cache age ' + Math.floor((payload.cache?.ageMs || 0) / 1000) + 's'));
  }

  async function refresh() {
    if (running) return;
    running = true;
    element('refresh').disabled = true;
    try {
      const response = await fetch('/api/orchestration/status', {method: 'GET', cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(12000)});
      const payload = await response.json();
      if (!payload || typeof payload.available !== 'boolean') throw Error('Invalid status response');
      render(payload);
    } catch {
      const notice = element('notice');
      notice.className = 'notice error';
      notice.textContent = 'The status page could not obtain current telemetry. Any displayed observations are stale; worker control is unchanged.';
    } finally {
      running = false;
      element('refresh').disabled = false;
    }
  }

  element('refresh').addEventListener('click', refresh);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void refresh(); });
  setInterval(() => { if (document.visibilityState === 'visible') void refresh(); }, 20000);
  void refresh();
})();
