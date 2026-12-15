# Time tracking

Delegatus logs the operator's worked hours to a ticket system (TaskFlow's
external REST API) from git commits. The operator configures it once and
never thinks about it again. It replaces a manual "plan, review, apply"
script and keeps that script's safety rule: a minute is never logged twice.

## 1. Outcome

On each workday, after a set hour, the day's hours (7 by default) are split
across the tickets the day's commits belong to and logged with that day's
date. Nothing reminds anyone, and there is no review step.

## 2. Settings

Installation settings: `<state>/time-tracking/settings.json`
(`src/lib/timeTracking/settings.ts`).

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | off | The clock logs nothing while off. |
| `projectsRoot` | `$HOME/Projects` | Projects whose root is under it are tracked. |
| `workdays` | Mon–Fri | `0` is Sunday. A six-day week is one click. |
| `runAt` | `19:00` | The cutoff, in the operator's time zone. |
| `hoursPerDay` | 7 | Quarter-hour steps. |
| `baseUrl` | empty | The ticket system's origin, entered by the operator. |
| `autoCreateTickets` | on | Off leaves work no ticket covers untracked. |
| `extraAuthorEmails` | none | Author addresses besides each repository's `user.email`. |
| `closedThrough` | set on first enable | Workdays up to this date are never logged. |

The API token is a key in Settings → Keys (`taskflow`, variable
`TASKFLOW_API_KEY`). It is written with mode 0600 and no route ever returns
its value.

Per-project settings live in `project-settings.json`:
- `trackTime` (on by default);
- `ticketProject`: the ticket system's project slug. When it is empty, the
  slug comes from the tickets that the repository's history names;
- `defaultTicket`.

Turning tracking on for the first time sets `closedThrough` to yesterday, so
days that the old script or the operator already logged are never logged again.

## 3. Clock

`startTimeTracking` (`controller.ts`) is started by the Viewer with the other
controllers. It wakes every ten minutes. While tracking is off, a wake reads one
file and stops. Only the release that owns traffic runs a pass.

Workday D closes at its cutoff, which is D at `runAt` in the zone. D's
commits are those after the previous workday's cutoff (at most seven days
back), up to and including D's own cutoff. So a commit made after the cutoff,
or on a day off, counts toward the next workday. A machine that was asleep at
the cutoff logs the missed days with their own dates when it wakes, oldest
first.

"Log now" closes today before its cutoff. Commits made after that go to the
next workday.

## 4. Sources

Tracked repositories:
- Delegatus's project roots, manual projects and the last scanned catalog,
  each under `projectsRoot`;
- every git repository directly inside `projectsRoot`;
- after removing projects that have `trackTime` off;
- deduplicated by git common directory, so the worktrees of a repository count
  once.

Each repository is read with `git log --all --source --no-merges` over the
window. A commit counts when its author address is the repository's own
`user.email` or one of the extra addresses. Delegatus's controller identity
never counts.

Agent sessions come from the board: each task's assignments, the scanner's
`cwd`, the session start and the last activity of each transcript.

## 5. Which ticket

`plan.ts`: the first rule that answers wins.

1. A ticket key in the commit subject (`TSK-12`, `TSK 12`, `TSK-10,12`).
   The ticket system is asked whether each key exists, so `UTF-8` never counts.
2. A ticket key in the branch that reached the commit (`feature/TSK-10-…`).
3. The board task whose agent made the commit:
   - a commit on a branch that is checked out in an agent's own worktree
     belongs to that agent;
   - otherwise it belongs to the session working in the repository at that
     moment (± 15 min). If several sessions match, the one that started last
     before the commit wins.

   The task's ticket comes from its binding (§5.3).
4. The project's default ticket.
5. A ticket created for the work when `autoCreateTickets` is on. Otherwise the
   work is untracked and counted as such on the day.

There is no "last ticket of the repository" guess.

### 5.1 Hours

The budget is `hoursPerDay`, split by commit count per ticket. Each ticket gets
at least 15 min when the budget allows. Values are rounded to 15 min, and the
heaviest ticket absorbs the rounding so the total stays exact. A day without
commits logs nothing.

### 5.3 Binding a board task

A task is bound only when its agent committed something. A question that never
touched a repository never reaches the ticket system. In order:

1. a key that the task's text or details name;
2. the open ticket of the project that a small model (Haiku, through the
   machine's Claude account) judges to be the same work; "loosely related"
   counts as no match;
3. the project's default ticket;
4. a new ticket titled after the task, in the active sprint.

The binding is kept, so a task that runs for a week logs to one ticket. The
operator can replace a binding in the panel. Later days follow the new ticket;
time already logged stays where it is, because the ticket system's API cannot
delete a log.

## 6. Ledger

`<state>/time-tracking/ledger.json` holds:
- per-day plans: each entry's ticket, minutes, why it was chosen, and its
  status (`pending`, `logged`, `failed`);
- task bindings;
- tickets created for commits outside any task, keyed by repository and date;
- learned prefix → slug mappings;
- the last pass.

A day's plan is made once. Each entry is sent at most once and its outcome is
written as soon as the API answers. If the API is unreachable, answers 429 or
answers 5xx, the pass stops and the day stays open, and the next pass sends only
what is left. Any other 4xx marks the entry `failed`, it stays visible, and the
day closes.

## 7. Ticket system API

The client is `taskflowClient.ts`. Every request carries `X-API-Key` and a
browser user agent, because an edge in front of the tracker refuses the default
one.

| Request | Purpose |
| --- | --- |
| `GET /api/external/tasks/<KEY>` | Does the ticket exist; its slug and sprint. |
| `GET /api/external/tasks?projectSlug=` | Open tickets for matching; the active sprint. |
| `POST /api/external/tasks` | Create a ticket. |
| `POST /api/external/tasks/<KEY>/time-logs` | Log time: `duration` in minutes, `loggedAt` at noon UTC of the day. |

The API has no "my logs for a day" read. Time logged by hand in the ticket
system is invisible here, so the same day's budget could be logged twice.

## 8. Interface

The project's ⋯ menu has a **Time tracking** page with:
- the project's switch, its ticket-system project and its default ticket;
- the installation's settings, with a link to the key in Keys;
- the last pass, with **Log now**;
- the latest ten days, with every entry and its status;
- board task bindings, each editable.

Routes:
- `GET` and `PUT /api/time-tracking`;
- `POST /api/time-tracking/run`;
- `PUT /api/time-tracking/bindings`;
- the project fields go through `/api/projects/settings`.

All of them pass the keys owner gate: only the operator's own page may read or
change them.
