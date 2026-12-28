import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { renderTextChangeDiff } from './mail.js';
import {
  escapeHtml,
  formatLocalDate,
  formatElapsedSince,
  latestInterestingChangeCell,
  link,
  pageTitleCell,
  renderTable,
  screenshotLinks
} from './runtimePolicy.js';
import type { MonitorResult, EmailDelivery, ReportContext } from './runtimeTypes.js';

const filters = [
  ['all', 'All'],
  ['changed', 'Changed'],
  ['failed', 'Needs attention'],
  ['deferred', 'Not checked'],
  ['healthy', 'Unchanged']
];
function reportFilters() {
  return (
    '<fieldset><legend>Show checks</legend>' +
    filters
      .map(
        ([id, label]) =>
          '<label><input type="radio" name="view" value="' +
          id +
          '" ' +
          (id === 'all' ? 'checked' : '') +
          '>' +
          label +
          '</label>'
      )
      .join('') +
    '</fieldset>'
  );
}

export function renderReport(
  {
    monitorHostname,
    reportsDir,
    monitorDir,
    localReportUrl
  }: {
    monitorHostname: string;
    reportsDir: string;
    monitorDir: string;
    localReportUrl?: string | null;
  },
  results: MonitorResult[],
  checkedAt: Date,
  emailDelivery: EmailDelivery | null = null,
  reportContext: ReportContext = {}
) {
  const alerts = results.flatMap((result) =>
    result.alerts.map((alert) => [
      pageTitleCell(result),
      link(result.url, result.label),
      alert.textDiff ? 'Text diff' : escapeHtml(alert.message),
      alert.textDiff
        ? renderTextChangeDiff(alert.textDiff.oldText, alert.textDiff.newText).html
        : escapeHtml(alert.observed),
      latestInterestingChangeCell(result, checkedAt),
      screenshotLinks(result)
    ])
  );
  const unchanged = results
    .filter((result) => result.status === 'unchanged' && result.observationsValidated)
    .map((result) => [
      pageTitleCell(result),
      link(result.url, result.label),
      result.notes.length > 0
        ? escapeHtml(result.notes.join(' '))
        : 'No configured alert condition triggered',
      result.httpStatus === null ? '—' : escapeHtml(String(result.httpStatus)),
      escapeHtml(formatLocalDate(result.checkedAt)),
      latestInterestingChangeCell(result, checkedAt)
    ]);
  const skippedRows = (reportContext.skippedTargets ?? []).map((skipped) => [
    escapeHtml(skipped.title || '(title unavailable)'),
    link(skipped.url, skipped.label),
    escapeHtml(skipped.reason ?? 'Not checked this run'),
    '—',
    skipped.checkedAt ? escapeHtml(formatLocalDate(skipped.checkedAt)) : '—',
    latestInterestingChangeCell(skipped, checkedAt)
  ]);
  const inconclusiveRows = results
    .filter((r) => !r.observationsValidated && r.status !== 'error')
    .map((r) => [
      pageTitleCell(r),
      link(r.url, r.label),
      'Inconclusive; prior baseline retained',
      latestInterestingChangeCell(r, checkedAt)
    ]);
  const diagnostics = results.flatMap((result) => {
    const rows = [];
    if (result.error) {
      rows.push([
        pageTitleCell(result),
        link(result.url, result.label),
        'Error',
        escapeHtml(result.error),
        latestInterestingChangeCell(result, checkedAt),
        screenshotLinks(result)
      ]);
    }
    for (const warning of result.warnings) {
      rows.push([
        pageTitleCell(result),
        link(result.url, result.label),
        'Warning',
        escapeHtml(warning),
        latestInterestingChangeCell(result, checkedAt),
        screenshotLinks(result)
      ]);
    }
    return rows;
  });
  if (emailDelivery?.message) {
    diagnostics.push([
      'Email delivery',
      '—',
      escapeHtml(emailDelivery.status),
      escapeHtml(emailDelivery.message),
      latestInterestingChangeCell({ lastInterestingChangeAt: checkedAt.toISOString() }, checkedAt),
      '—'
    ]);
  }

  const latestReportPath = reportContext.latestReportPath ?? join(reportsDir, 'latest.html');
  const reportHref = localReportUrl ?? pathToFileURL(latestReportPath).href;
  const reportsDirHref = pathToFileURL(reportContext.reportsDir ?? reportsDir).href;
  const logsDirHref = pathToFileURL(reportContext.logsDir ?? join(monitorDir, 'logs')).href;
  const quickLinksHtml = [
    `<a href="${escapeHtml(reportHref)}">${localReportUrl ? 'Open local web report' : 'Open latest report'}</a>`,
    `<a href="${escapeHtml(reportsDirHref)}">Reports folder</a>`,
    `<a href="${escapeHtml(logsDirHref)}">Logs folder</a>`
  ].join(' &mdash; ');

  const fullText = results
    .map(
      (result) => `
      <details ${result.status === 'unchanged' ? '' : 'open'}>
        <summary><span class="status ${escapeHtml(result.status)}">${escapeHtml(result.status)}</span>
          ${escapeHtml(result.title || '(title unavailable)')} \u2014 ${escapeHtml(result.label)}</summary>
        <p>URL: ${link(result.finalUrl, result.finalUrl)}</p>
        <p>HTTP status: ${result.httpStatus === null ? 'unknown' : escapeHtml(String(result.httpStatus))}</p>
        <p>Latest interesting change: ${latestInterestingChangeCell(result, checkedAt)}</p>
        ${result.screenshotPath || result.diffScreenshotPath ? `<p>${screenshotLinks(result)}</p>` : ''}
        <pre>${escapeHtml(result.text || '(No page text captured.)')}</pre>
      </details>`
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src file: data:; style-src 'unsafe-inline'">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Private page monitor \u2014 ${escapeHtml(formatLocalDate(checkedAt.toISOString()))}</title>
  <style>
    body { font: 14px/1.5 system-ui, sans-serif; color: #172033; background: #f5f7fb; margin: 0; padding: 24px; }
    main { max-width: 1200px; margin: auto; }
    h1, h2 { color: #102a43; }
    table { width: 100%; border-collapse: collapse; background: white; margin: 12px 0 28px; }
    th, td { text-align: left; vertical-align: top; border: 1px solid #d8e1eb; padding: 9px; }
    th { background: #eaf0f7; }
    details { background: white; border: 1px solid #d8e1eb; border-radius: 6px; margin: 10px 0; padding: 10px; }
    summary { cursor: pointer; font-weight: 600; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 620px; overflow: auto; background: #111827; color: #f9fafb; padding: 14px; }
    .status { display: inline-block; border-radius: 999px; padding: 2px 8px; margin-right: 6px; color: white; background: #52616b; }
    .status.unchanged { background: #18794e; }
    .status.alert { background: #b42318; }
    .status.warning { background: #b54708; }
    .status.error { background: #7a271a; }
    .muted { color: #52616b; }
    main { overflow-wrap: anywhere; }
    img { max-width: 100%; height: auto; }
    table { display: block; overflow-x: auto; }
    :focus-visible { outline: 3px solid #185bb0; outline-offset: 3px; }
    fieldset { display:flex; flex-wrap:wrap; gap:4px; padding:4px; border:0; min-width:0; }
    fieldset label { cursor:pointer; padding:8px; border-radius:6px; background:white; }
    fieldset label:has(:checked) { color:white; background:#174966; }
    ${filters
      .slice(1)
      .map(
        ([id]) =>
          'main:has(input[value="' + id + '"]:checked) .view:not(.' + id + ') { display:none; }'
      )
      .join('\n')}
    @media (max-width: 800px) {
      body { padding: 12px; }
      table:has(td[data-label]) thead { position:absolute; clip-path:inset(50%); width:1px; overflow:hidden; }
      table:has(td[data-label]) :is(tbody,tr,td) { display:block; }
      tr:has(td[data-label]) { margin-bottom: 12px; border: 1px solid #c9d6e5; }
      td[data-label] { border:0; border-bottom:1px solid #edf2f7; }
      td[data-label]::before { display:block; font-weight:600; color:#334e68; content:attr(data-label); }
    }
  </style>
</head>
<body>
<main>
  <h1>Private page monitor</h1>
  <p class="muted">Generated ${escapeHtml(formatLocalDate(checkedAt.toISOString()))} on ${escapeHtml(monitorHostname)}. Notifications are stateful: persistent identical alerts are not repeated.</p>
  <p>${quickLinksHtml}</p>
  ${reportFilters()}
  <section class="view changed"><h2>Alerts</h2>
  ${renderTable(['Title', 'URL', 'Condition', 'Observed', 'Latest interesting change', 'Images'], alerts, 'No alert condition triggered.')}
  </section><section class="view failed"><h2>Errors and warnings</h2>
  ${renderTable(['Title', 'URL', 'Type', 'Message', 'Latest interesting change', 'Images'], diagnostics, 'No errors or warnings.')}
  <h2>Inconclusive checks</h2>
  ${renderTable(['Title', 'URL', 'Result', 'Latest interesting change'], inconclusiveRows, 'No inconclusive checks.')}
  </section><section class="view history">
  ${
    reportContext.metrics
      ? `<h2>Monitoring health</h2><p>Unsent events: ${reportContext.metrics.unsentEvents}; history backlog: ${reportContext.metrics.historyBacklog}. Sustained degradation: ${escapeHtml(reportContext.metrics.sustainedDegradation.join(', ') || 'none')}.</p>${renderTable(
          [
            'Target',
            'Validated success',
            'Last attempt',
            'Last validated success',
            'Time since success',
            'Duration (seconds)',
            'Rejected candidates',
            'Recovered retries'
          ],
          reportContext.metrics.targets.map((t) => [
            escapeHtml(t.target),
            t.validatedSuccessRate === null
              ? 'No attempts'
              : `${(t.validatedSuccessRate * 100).toFixed(1)}%`,
            escapeHtml(formatLocalDate(t.lastAttempt)),
            t.lastSuccess ? escapeHtml(formatLocalDate(t.lastSuccess)) : 'None recorded',
            t.lastSuccess ? escapeHtml(formatElapsedSince(t.lastSuccess, checkedAt)) : 'Unknown',
            (t.durationMs / 1000).toFixed(1),
            String(t.rejectedCandidates),
            String(t.recoveredRetries)
          ]),
          'No check records yet'
        )}`
      : ''
  }
  ${reportContext.periodHtml ? '<details><summary>Reporting period and retained diagnostics</summary>' + reportContext.periodHtml + '</details>' : ''}
  </section><section class="view healthy"><h2>Validated unchanged pages in this run</h2>
  ${renderTable(['Title', 'URL', 'Result', 'HTTP', 'Checked', 'Latest interesting change'], unchanged, 'No page completed as validated unchanged.')}
  </section><section class="view deferred"><h2>Not checked this run</h2>
  ${renderTable(['Title', 'URL', 'Result', 'HTTP', 'Last attempt', 'Latest interesting change'], skippedRows, 'All enabled pages were checked.')}
  </section><section class="view history"><h2>Captured page text</h2>
  ${fullText}
  </section>
</main>
</body>
</html>`;
}
