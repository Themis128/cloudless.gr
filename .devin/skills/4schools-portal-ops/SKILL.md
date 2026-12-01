# 4schools-portal-ops

Drive the **4schools parent portal** (ΕΠΑΦΟΣ school platform) — used for Ιορδανάκειον
Σύγχρονα Εκπαιδευτήρια (Δημοτικό), child account **ΘΕΜΙΣΤΟΚΛΗΣ** — to read the daily
«Κύριο πιάτο ημέρας» (school meal menu) and other school announcements.

## Sites & identity

| URL | What |
|---|---|
| `https://www.edu4schools.gr/Account/Login` | Parent/guardian login (the real portal) |
| `https://www.edu4schools.gr/SP/Main/Home` | Parent home (calendar + today's events) |
| `https://www.edu4schools.gr/SP/SPEvents/Calendar` | Full month calendar («Περισσότερα») |
| `https://www.edu4schools.gr/SP/SPHelp/Index?code=Home` | Built-in help centre (requires login) |
| `https://so.simple.edu.gr/...` | **Same application** under another brand — identical robots.txt, same ΕΠΑΦΟΣ footer. URLs/paths interchangeable. |
| `https://www.iordanakeion.gr/site/` | Public Joomla brochure site — **no menu/sίτιση info here**, do not look for it |

- Login is user-specific; credentials come from the school (parent gets them by email).
  Agents never type passwords — the **user logs in** in the Playwright-driven window.
- School identity shown top-left: `ΙΟΡΔΑΝΑΚΕΙΟΝ ΣΥΓΧΡΟΝΑ ΕΚΠΑΙΔΕΥΤΗΡΙΑ – ΔΗΜΟΤΙΚΟ`,
  year chip `2026-2027`, user chip `ΘΕΜΙΣΤΟΚΛΗΣ Γεια σας`.

## Where the daily menu («κύριο πιάτο») lives — VERIFIED 2026-12-01

The school email tells parents: *«μπορείτε με είσοδο στον λογαριασμό σας … να βλέπετε το
κύριο πιάτο ημέρας στη στήλη: "Γεγονότα"»*.

«Γεγονότα» = the **`#ev-list` events column** under the calendar. Mechanics (from the
page's own JS):

- `dateClick` on a calendar day → `GetDayEvents('YYYY-MM-DD')` →
  `POST /SP/SPEvents/Search {period:0, studId:0, day}` → renders that day's events
  into `#ev-list`.
- Clicking an event chip → `ShowDayEvents(event)` → same `GetDayEvents` for that day.
- `ShowEvent(event)` (modal `#modal-event`, header «Γεγονός», body `#event-details`)
  exists for event detail but is not what the menu uses — the food entry is a
  calendar **event** shown in the Γεγονότα list.

**Best path — no clicking needed**, just call the global directly, then read
`#ev-list` **after its text changes** (it keeps showing the previous day until
the AJAX lands — a fixed delay can return stale data):

```js
GetDayEvents('2026-12-01');   // YYYY-MM-DD — see scripts/day-menu.js for the
                            // full change-detection poll
```

Verified output: `Δεκ 01 Β ΦΑΓΗΤΟ Κύριο πιάτο ημέρας: Μακαρόνια με σάλτσα καρότου. Έλαβα γνώση`
(each entry has an «Έλαβα γνώση» ack button → `Review(eventId, studentIds)`).

- Home page initially loads **today's** events into `#ev-list` automatically.
- Days with no entries return `Δεν βρέθηκαν καταχωρήσεις` — the menu appears to be
  published only ~1-2 days ahead (2026-12-03..05 were empty on 12-01).
- There is **no** dedicated «Μενού»/«Σίτιση» menu item — food is only a calendar event.

### Full parent menu map (from DOM audit)

- `Αρχική` → `/SP/Main/Home`
- `ΕΠΙΚΟΙΝΩΝΙΑ` → `Ημερολόγιο` `/SP/SPEvents/Calendar`, `Χρήσιμα έγγραφα` `/SP/SPUsefulDocs2/Index`
- `ΣΠΟΥΔΕΣ` → `Καθηκοντολόγιο` `/SP/SPHomework/Index`, `Μαθήματα` `/SP/SPLessons/Lessons`,
  `Εργασίες` `/SP/SPAssign/Index?init=true`, `Εκπαιδευτικό υλικό` `/SP/SPMaterial/Index`,
  `Παρατηρήσεις` `/SP/SPFollowUp/Index`, `Συνημμένα` `/SP/SPDocs/Index`
- `ΠΛΗΡΟΦΟΡΙΕΣ` → `Οι Διδάσκοντες` `/SP/SPInfo/Teachers`, `Το Σχολείο` `/SP/SPInfo/Schools`
  (school contact card only — no menu)
- Child chip dropdown → `Αλλαγή κωδικού πρόσβασης` `/SP/SPAccount/Manage`, `Αποσύνδεση` `/Account/Logoff`
- `Κέντρο Βοήθειας` top bar → `/SP/SPHelp/Index?code=<area>`

## Driving it — playwright-external MCP

Use the **`playwright-external`** MCP server (NOT `playwright` — that one is a fresh
profile, always logged out). It drives the window where the user logs in.

- `browser_navigate` → `https://www.edu4schools.gr/SP/Main/Home`
- If redirected to `/Account/Login` → **ask the user to log in**, then continue.
- `browser_evaluate` for everything else (menus are `javascript:;` dropdowns — JS is
  more reliable than snapshot refs on this site).

### Useful snippets (paste into `browser_evaluate`)

Get any day's «Γεγονότα» (the menu channel) — the reliable path. `#ev-list` keeps
showing the previous day's events until the AJAX lands, so wait for the text to
**change** (not just a fixed delay):

```js
() => {
  const el0 = document.getElementById('ev-list');
  const before = el0 ? el0.innerText.replace(/\s+/g,' ').trim() : '';
  GetDayEvents('2026-12-01');                    // YYYY-MM-DD
  return new Promise(r => {
    let n = 0;
    const t = () => {
      const el = document.getElementById('ev-list');  // re-query: node may be replaced
      const txt = el ? el.innerText.replace(/\s+/g,' ').trim() : '';
      if (txt !== before || ++n > 12) r(txt || '(empty #ev-list)');
      else setTimeout(t, 400);
    };
    setTimeout(t, 400);
  });
}
```

List all nav links (dropdowns are `javascript:;` — enumerate the DOM):

```js
() => Array.from(document.querySelectorAll('a'))
  .map(a => ({t: a.textContent.trim().replace(/\s+/g,' ').slice(0,60), h: a.getAttribute('href')}))
  .filter(x => x.t)
```

Dismiss the session keep-alive prompt (it's an `<a id="sessYes">`, not a button):

```js
() => { const y = document.getElementById('sessYes'); if (y) y.click(); return 'ok'; }
```

`scripts/day-menu.js` wraps the `GetDayEvents` call with polling — use it as-is after
changing the `DAY` constant.

## Gotchas (learned 2026-12-01)

- **«Ειδοποίηση λήξης σύνδεσης» modal** (`Ναι`/`Όχι`) is a keep-alive prompt, not an
  error — it re-appears periodically (~every few min of activity). Dismiss with
  `document.getElementById('sessYes').click()` (calls `RefreshSession()`).
- Clicking a calendar day does NOT open a detail modal on the home page — it calls
  `GetDayEvents(dateStr)` which **replaces `#ev-list`** with that day's events.
  The `#modal-event` «Πληροφορίες/Γεγονός» modal exists but only via `ShowEvent()`.
- Synthetic `.click()` on FullCalendar cells is unreliable; `browser_click` with a
  `td.fc-daygrid-day[data-date="YYYY-MM-DD"]` selector works for real clicks —
  but for reading the menu, `GetDayEvents()` directly is simpler and always works.
- Days further out than ~2 days return `Δεν βρέθηκαν καταχωρήσεις` — menu is published
  incrementally, not a month ahead.
- Language/culture switcher exists (`/SP/Main/Culture?c=el-GR|en-GB|sq-AL`) — default el-GR.
- No sitemap.xml anywhere (edu4schools.gr, so.simple.edu.gr, iordanakeion.gr all 404/403);
  `robots.txt` only lists disallowed app paths.
- Session is cookie-based; if the user logs out, everything redirects to
  `/Account/Login?ReturnUrl=...` — just ask them to sign in again.

## When the email-notification outage matters

The school notified parents (από `contact@iordanakeion.gr`, platform «Έπαφος - 4schools»)
that **email** alerts for «κύριο πιάτο ημέρας» are temporarily impossible; the portal
calendar remains the working channel. If asked "where do I see the menu": answer =
portal → Αρχική/Ημερολόγιο → click the day → «Γεγονότα» shows `Β ΦΑΓΗΤΟ / Κύριο πιάτο
ημέρας:`.
