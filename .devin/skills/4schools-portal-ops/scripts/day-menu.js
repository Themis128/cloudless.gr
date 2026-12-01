// day-menu.js — paste into playwright-external `browser_evaluate`.
// Returns the «Γεγονότα» (events) list for a given date on the 4schools
// parent portal — this is where «Κύριο πιάτο ημέρας» (Β ΦΑΓΗΤΟ) appears.
// Requires: logged in, on /SP/Main/Home (the calendar page /SP/SPEvents/Calendar
// exposes the same GetDayEvents() global).
//
// Verified 2026-12-01: GetDayEvents('YYYY-MM-DD') -> POST /SP/SPEvents/Search
// -> renders into #ev-list. Days with no entries return «Δεν βρέθηκαν καταχωρήσεις»
// (menu appears to be published ~1-2 days ahead).
//
// NOTE: #ev-list keeps showing the PREVIOUS day's events until the AJAX
// returns — this waits for the text to actually CHANGE before resolving
// (with a ~5 s timeout fallback).

() => {
  const DAY = '2026-12-01'; // <-- change to YYYY-MM-DD
  if (typeof GetDayEvents !== 'function') {
    return 'GetDayEvents() not available — are you on /SP/Main/Home logged in?';
  }
  const el0 = document.getElementById('ev-list');
  const before = el0 ? el0.innerText.replace(/\s+/g, ' ').trim() : '';
  GetDayEvents(DAY);
  return new Promise(resolve => {
    let tries = 0;
    const tick = () => {
      // re-query each tick — the portal may replace the node
      const el = document.getElementById('ev-list');
      const txt = el ? el.innerText.replace(/\s+/g, ' ').trim() : '';
      if (txt !== before || ++tries > 12) {
        resolve(txt || '(empty #ev-list)');
      } else {
        setTimeout(tick, 400);
      }
    };
    setTimeout(tick, 400);
  });
}
