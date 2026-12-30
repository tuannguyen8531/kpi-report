# Work Hours Tracker

A Chrome and Edge extension for tracking GitLab work hours, managing leave, and exporting monthly KPI reports.

## Features

- Daily, weekly and monthly hours from GitLab Tasks and merge requests, synced every 30 minutes.
- Leave, daily notes and work outside GitLab, stored locally.
- Assigned Tasks with due dates and suggested start dates.
- Editable daily reports and monthly time allocation by project.
- Excel export with KPI scoring, and CSV export for the [Python CLI](../README.md).
- Reminders for notes, due Tasks, missing hours and Odoo attendance.
- Compact popup and full-screen dashboard.

## Installation

Requires Chrome 120+ or a compatible Edge version, and GitLab 18. There is no build step.

1. Download or clone this repository.
2. Open `chrome://extensions` or `edge://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` directory.

After updating the source, click **Reload** on the extensions page.

## Setup

1. Open the extension and enter your GitLab URL and a personal access token with the `read_api` scope.
2. Click **Start Tracking** and allow access to the server.

All projects with your timelogs are detected automatically. To rename projects in reports, edit **Projects (JSON)** in **Settings → GitLab**:

```json
[
  {"project": "Project A", "url": "group/project-a"}
]
```

## Usage

- **Calendar:** select a date to view its month, or double-click it for details and notes.
- **Logs:** browse logged work and add work outside GitLab.
- **Leave:** record time off, one entry per day.
- **Tasks:** view assigned open Tasks. Click **Refresh** to update the list.
- **Report:** write the daily report, review the monthly summary, and export Excel or CSV.

Good to know:

- Only your own Task and merge request timelogs count; Issue timelogs are excluded.
- Targets are 8 hours per day, 40 per week and 192 per month, including leave.
- Tasks labeled `UNPLANNED` are reported as `Phát sinh`; all other work is `Kế hoạch`.
- Exports require a successful sync. To use the CSV with the CLI, place it in the repository's `input/` directory.

`Reopen count` counts GitLab Task reopen events in the report month using the system time zone. Initial creation is excluded. Missing history, merge requests and manual entries use `0`.

## Reminders

Reminders use the system timezone. The browser must be running and notifications must be allowed.

| Reminder | When |
| --- | --- |
| Daily note and due Tasks | At the configured time, 10:00 by default |
| Missing hours | After the evening check-out time on weekdays, if the day is below 8 hours; requires Odoo to be connected |
| Odoo attendance | At each attendance time on weekdays, then after 10, 20 and 30 minutes |

## Odoo attendance

Supports Odoo 17 through your existing login in the same browser. In **Settings → Odoo**, enter the server URL, then click **Save & Connect**. No Odoo password or cookie is stored.

- Reminders for each attendance time stop once attendance is confirmed.
- If Odoo cannot be read and only reminders are on, you get one plain reminder at each attendance time.
- If Odoo cannot be read while automatic attendance is on, a warning shows the cause. Click **Mute this warning today** to silence connection warnings for the day.
- Days with 8 or more hours of recorded leave are skipped.

## Data and privacy

- Data stays in local extension storage, separated by GitLab account and server. GitLab data is only read, never modified.
- By default, you enter the GitLab token again after restarting the browser. On a personal computer, select **Remember token across browser sessions** to keep it on that device; leave it off on shared computers.
- Uninstalling the extension deletes its data. Use **Settings → General → Backup and restore** to export leave, manual work, notes and settings first. Backups exclude tokens and daily report drafts.

## Development

Source files are in `src/`. Run the tests with Node.js 20+:

```bash
cd extension
npm test
```
