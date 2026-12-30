# Work Report Generator

Generate monthly work and KPI reports from GitLab. There are two ways to use it:

- **[Chrome / Edge extension](extension/README.md):** track hours, leave and Tasks, and export Excel reports from the browser. No CLI needed.
- **Python CLI:** generate the same Excel report from a monthly CSV file. Described below.

Both support **GitLab 18** and need a personal access token with the `read_api` scope.

## CLI setup

Requires Python 3.12+ and [uv](https://docs.astral.sh/uv/).

```bash
uv sync
cp .env.example .env
```

Set your GitLab URL and token in `.env`:

```dotenv
GITLAB_URL=https://gitlab.example.com
GITLAB_TOKEN=your_gitlab_token
```

## Input

Export a CSV from the extension, or create one, and save it as `input/tasks_MM_YYYY.csv`:

```csv
Project,Task,Type,Time,Date
Project A (group/project-a),1573,TASK,5,"October 1, 2026"
Project A (group/project-a),102,MR,2.5,"October 2, 2026"
Nghiên cứu,Internal research,MANUAL,2,"October 3, 2026"
OFF,Annual Leave,OFF,8,"October 5, 2026"
```

| Column | Value |
| --- | --- |
| `Project` | `Name (group/path)`, `Nghiên cứu` for manual work, or `OFF` for leave |
| `Task` | Task or merge request ID, manual work name, or leave reason |
| `Type` | `TASK`, `MR`, `MANUAL` or `OFF` |
| `Time` | Hours; decimals are supported |
| `Date` | `Month Day, Year` in English |

To use custom project names without a path, copy `projects.json.example` to `projects.json` and map each name to its GitLab path.

## Usage

```bash
uv run report -m 10 -y 2026
```

Reports are written to `output/YYYY/MM/`:

- `report_MM_YYYY.csv`: task data with GitLab dates and estimates.
- `report_MM_YYYY.xlsx`: work report and KPI scoring sheet (**Chấm điểm KPI**). Scores recalculate when opened in Excel; self-assessment fields are left for you to fill in.

`Reopen count` counts GitLab Task reopen events in the report month using the system time zone. Initial creation is excluded. Missing history, merge requests and manual entries use `0`.

To change the Excel filename, pass `--excel-pattern "Report - KPI (MM-YYYY)"` or set `EXCEL_PATTERN` in `.env`.

Tasks labeled `UNPLANNED` are reported as `Phát sinh`; all other work is `Kế hoạch`. Leave appears only in the scoring sheet's explanation.

## Development

The Python tests also compare CLI and extension output, so they require Node.js.

```bash
uv run python -m unittest discover -s tests
npm test --prefix extension
```
