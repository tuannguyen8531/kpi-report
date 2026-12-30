import {MANUAL_PROJECT, projectName, today} from './core.js';

// Pure JavaScript implementation of KPI Excel report generation.
// Equivalent to Python's kpi_report (processor.py, gitlab.py, report.py).

export const OUTPUT_COLUMNS = [
  'Url', 'Start date', 'Due date', 'Closed date', 'Estimate',
  'Spent', 'Reopen count', 'Task Type', 'Progress',
];

export const DEFAULT_TASK_TYPE = 'Kế hoạch';
export const DEFAULT_PROGRESS = 'Đúng hạn';

export const QUERY_WORK_ITEM = `
query($fullPath: ID!, $iid: String!, $labelsAfter: String) {
  namespace(fullPath: $fullPath) {
    workItem(iid: $iid) {
      closedAt
      widgets {
        ... on WorkItemWidgetStartAndDueDate {
          startDate
          dueDate
        }
        ... on WorkItemWidgetLabels {
          labels(first: 100, after: $labelsAfter) {
            nodes { title }
            pageInfo { hasNextPage endCursor }
          }
        }
        ... on WorkItemWidgetTimeTracking {
          timeEstimate
        }
      }
    }
  }
}
`;

export const QUERY_MERGE_REQUEST = `
query($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      timeEstimate
    }
  }
}
`;

export {formatExcelFilename} from './core.js';

/**
 * Format Date or ISO date string into MM/DD/YYYY format.
 */
export function formatMonthDayYear(dateInput) {
  if (!dateInput) return '';
  let dateObj;
  if (dateInput instanceof Date) {
    dateObj = dateInput;
  } else if (typeof dateInput === 'string') {
    if (/^\d{4}-\d{2}-\d{2}/.test(dateInput)) {
      const [y, m, d] = dateInput.slice(0, 10).split('-').map(Number);
      dateObj = new Date(Date.UTC(y, m - 1, d));
    } else {
      dateObj = new Date(dateInput);
    }
  } else {
    return '';
  }
  if (!Number.isFinite(dateObj.getTime())) return '';
  const mm = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dateObj.getUTCDate()).padStart(2, '0');
  const yyyy = dateObj.getUTCFullYear();
  return `${mm}/${dd}/${yyyy}`;
}

/**
 * Parse MM/DD/YYYY string into a UTC Date object.
 */
export function parseMonthDayYear(str) {
  if (!str || typeof str !== 'string') return null;
  const parts = str.split('/');
  if (parts.length !== 3) return null;
  const [mm, dd, yyyy] = parts.map(Number);
  if (!mm || !dd || !yyyy) return null;
  return new Date(Date.UTC(yyyy, mm - 1, dd));
}

/**
 * Group timelogs by (project, task, type).
 * Aggregates spent hours and finds earliest date.
 */
export function processProjectData(logs) {
  const groups = new Map();

  for (const log of logs) {
    if (log.project === 'OFF') continue;
    const key = `${log.project}:::${log.task}:::${log.type}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        Project: log.project,
        Task: String(log.task),
        Type: log.type,
        Title: log.title || '',
        State: log.state || null,
        minDate: log.date,
        Spent: Number(log.hours) || 0,
      });
    } else {
      existing.Spent += Number(log.hours) || 0;
      if (log.date < existing.minDate) {
        existing.minDate = log.date;
      }
      if (!existing.State && log.state) {
        existing.State = log.state;
      }
    }
  }

  const result = [];
  for (const item of groups.values()) {
    result.push({
      Project: item.Project,
      Task: item.Task,
      Type: item.Type,
      Title: item.Title,
      State: item.State || null,
      Start_date: formatMonthDayYear(item.minDate),
      Spent: Number(item.Spent.toFixed(4)),
    });
  }

  return result;
}

/**
 * Process OFF (time off) entries.
 */
export function processOffData(leaves) {
  const result = [];
  for (const leaf of leaves) {
    result.push({
      Project: 'OFF',
      Task: leaf.reason || 'OFF',
      Type: 'OFF',
      Start_date: formatMonthDayYear(leaf.day),
      Spent: Number(leaf.hours) || 0,
    });
  }
  return result.sort((a, b) => a.Start_date.localeCompare(b.Start_date));
}

/**
 * Parse GraphQL work item response into standardized date/estimate dict.
 */
export function parseWorkItemResponse(data) {
  const info = {
    start_date: '',
    due_date: '',
    closed_date: '',
    estimate: '',
    task_type: DEFAULT_TASK_TYPE,
  };

  try {
    const workItem = data?.namespace?.workItem;
    if (!workItem) return info;

    if (workItem.closedAt) {
      info.closed_date = formatMonthDayYear(workItem.closedAt);
    }

    const widgets = workItem.widgets || [];
    for (const widget of widgets) {
      if (widget.labels?.nodes?.some((label) => String(label?.title || '').trim().toUpperCase() === 'UNPLANNED')) {
        info.task_type = 'Phát sinh';
      }
      if (widget.startDate) {
        info.start_date = formatMonthDayYear(widget.startDate);
      }
      if (widget.dueDate) {
        info.due_date = formatMonthDayYear(widget.dueDate);
      }
      if (widget.timeEstimate) {
        info.estimate = (widget.timeEstimate / 3600).toFixed(2);
      }
    }
  } catch (err) {
    console.warn('Error parsing work item response:', err);
  }

  return info;
}

/**
 * Parse GraphQL merge request response into estimate.
 */
export function parseMergeRequestResponse(data) {
  const info = { estimate: '' };
  try {
    const mr = data?.project?.mergeRequest;
    if (!mr) return info;
    if (mr.timeEstimate) {
      info.estimate = (mr.timeEstimate / 3600).toFixed(2);
    }
  } catch (err) {
    console.warn('Error parsing merge request response:', err);
  }
  return info;
}

// GitLab excludes initial creation from resource state events.
async function countReopens(config, token, projectPath, iid) {
  const url = `${config.url}/api/v4/projects/${encodeURIComponent(projectPath)}/issues/${encodeURIComponent(iid)}/resource_state_events`;
  const seen = new Set();
  let count = 0;
  for (let page = 1; ; page++) {
    const response = await fetch(`${url}?per_page=100&page=${page}`, {
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(25000),
      headers: {Authorization: `Bearer ${token}`},
    });
    if (!response.ok) throw new Error(`GitLab HTTP ${response.status}`);
    const events = await response.json();
    if (!Array.isArray(events)) throw new Error('Invalid GitLab state events');
    const previousSize = seen.size;
    for (const event of events) {
      if (event.id == null || !event.state) throw new Error('Invalid GitLab state event');
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      if (['opened', 'reopened'].includes(event.state) && today(new Date(event.created_at)).slice(0, 7) === config.reportMonth) {
        count++;
      }
    }
    const next = response.headers.get('X-Next-Page');
    if (next === '' || (next === null && events.length < 100)) return count;
    if (seen.size === previousSize || (next !== null && Number(next) !== page + 1)) {
      throw new Error('Invalid GitLab state event page');
    }
  }
}

/**
 * Enrich tasks with GitLab dates and estimates.
 * Handles concurrency and errors gracefully.
 */
export async function enrichTasks(requestFn, config, token, tasks, onProgress = null) {
  const urlMap = new Map((config.projects || []).map((p) => [p.project, p.url]));
  const enrichmentMap = new Map();
  const uniqueItems = new Map();

  for (const t of tasks) {
    const key = `${t.Project}:::${t.Task}:::${t.Type}`;
    if (!uniqueItems.has(key)) {
      uniqueItems.set(key, t);
    }
  }

  const items = [...uniqueItems.values()];
  let completed = 0;

  // Process in small batches of concurrent requests to prevent rate limiting
  const CONCURRENCY = 6;
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    const batch = items.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async (item) => {
      const key = `${item.Project}:::${item.Task}:::${item.Type}`;
      const projectPath = urlMap.get(item.Project);

      if (!projectPath || item.Project === 'OFF' || item.Type === 'MANUAL') {
        enrichmentMap.set(key, { start_date: '', due_date: '', closed_date: '', estimate: '' });
        return;
      }

      try {
        if (item.Type === 'TASK') {
          let labelsAfter = null;
          const seen = new Set();
          let info;
          do {
            const data = await requestFn(config, token, QUERY_WORK_ITEM, {
              fullPath: projectPath, iid: String(item.Task), labelsAfter,
            });
            const parsed = parseWorkItemResponse(data);
            info ||= parsed;
            if (parsed.task_type === 'Phát sinh') info.task_type = parsed.task_type;
            const labels = data?.namespace?.workItem?.widgets?.find((widget) => widget.labels)?.labels;
            if (info.task_type === 'Phát sinh' || !labels?.pageInfo?.hasNextPage) break;
            labelsAfter = labels.pageInfo.endCursor;
            if (!labelsAfter || seen.has(labelsAfter)) throw new Error('GitLab returned an invalid label pagination cursor.');
            seen.add(labelsAfter);
          } while (labelsAfter);
          if (config.reportMonth) {
            try {
              info.reopen_count = await countReopens(config, token, projectPath, item.Task);
            } catch {
              // Keep other metadata and retry missing history on the next export.
              enrichmentMap.failed = true;
              info.reopen_count = 0;
            }
          }
          enrichmentMap.set(key, info);
        } else if (item.Type === 'MR') {
          const data = await requestFn(config, token, QUERY_MERGE_REQUEST, {
            fullPath: projectPath,
            iid: String(item.Task),
          });
          const mrInfo = parseMergeRequestResponse(data);
          enrichmentMap.set(key, {
            start_date: '',
            due_date: '',
            closed_date: '',
            estimate: mrInfo.estimate,
          });
        } else {
          enrichmentMap.set(key, { start_date: '', due_date: '', closed_date: '', estimate: '' });
        }
      } catch (err) {
        enrichmentMap.failed = true;
        console.warn(`GitLab enrichment failed for ${item.Project} ${item.Type} #${item.Task}:`, err);
        enrichmentMap.set(key, { start_date: '', due_date: '', closed_date: '', estimate: '' });
      } finally {
        completed++;
        if (typeof onProgress === 'function') {
          onProgress(completed, items.length);
        }
      }
    }));
  }

  return enrichmentMap;
}

/**
 * Build structured project DataFrames and stats ready for Excel export.
 */
export function buildProjectData(groupedProjects, enrichmentMap, config) {
  const urlMap = new Map((config.projects || []).map((p) => [p.project, p.url]));
  const projectOrder = (config.projects || []).map((p) => p.project).filter((p) => p !== 'OFF');
  if (groupedProjects.some(row => row.Type === 'MANUAL') && !projectOrder.includes(MANUAL_PROJECT)) projectOrder.push(MANUAL_PROJECT);

  let totalTasks = 0;
  let totalSpent = 0.0;
  let totalEstimate = 0.0;

  const projectBlocks = [];

  for (const project of projectOrder) {
    const tasksInProject = groupedProjects
      .filter((t) => t.Project === project)
      .sort((a, b) => a.Start_date.localeCompare(b.Start_date));

    if (!tasksInProject.length) continue;

    const projectPath = urlMap.get(project) || '';
    const taskRows = [];

    for (const row of tasksInProject) {
      const key = `${row.Project}:::${row.Task}:::${row.Type}`;
      const enriched = enrichmentMap.get(key) || {
        start_date: '',
        due_date: '',
        closed_date: '',
        estimate: '',
      };

      let url = '';
      if (projectPath) {
        const base = `${config.url}/${projectPath}/-/`;
        if (row.Type === 'TASK') {
          url = `${base}work_items/${row.Task}`;
        } else if (row.Type === 'MR') {
          url = `${base}merge_requests/${row.Task}`;
        }
      }

      let finalStart = '';
      let finalDue = '';
      let finalClosed = '';

      if (row.Type === 'MR') {
        finalStart = row.Start_date;
        finalDue = row.Start_date;
        finalClosed = row.Start_date;
      } else {
        finalStart = enriched.start_date || row.Start_date;
        finalDue = enriched.due_date;
        finalClosed = enriched.closed_date;
      }

      const finalEstimate = enriched.estimate;
      const spentNum = Number(row.Spent) || 0;

      totalTasks++;
      totalSpent += spentNum;
      if (finalEstimate) {
        const estNum = parseFloat(finalEstimate);
        if (Number.isFinite(estNum)) totalEstimate += estNum;
      }

      taskRows.push({
        Task: row.Task,
        Type: row.Type,
        Title: row.Title || '',
        Url: url,
        'Start date': finalStart,
        'Due date': finalDue,
        'Closed date': finalClosed,
        Estimate: finalEstimate,
        Spent: spentNum,
        'Reopen count': enriched.reopen_count ?? 0,
        'Task Type': row.Type === 'TASK' ? enriched.task_type || DEFAULT_TASK_TYPE : DEFAULT_TASK_TYPE,
        Progress: DEFAULT_PROGRESS,
        State: row.State || null,
      });
    }

    projectBlocks.push({
      project,
      tasks: taskRows,
    });
  }

  const stats = {
    totalTasks,
    totalSpent: Number(totalSpent.toFixed(4)),
    totalEstimate: Number(totalEstimate.toFixed(4)),
  };

  return { projectBlocks, stats };
}

/**
 * Fill the Excel template with data and formulas matching report.py.
 */
export async function generateExcelWorkbook(templateBuffer, reportData, ExcelJS) {
  const {
    month,
    year,
    projectBlocks = [],
    offEntries = [],
  } = reportData;

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(templateBuffer);

  const sheet = workbook.getWorksheet('Báo cáo công việc');
  if (!sheet) {
    throw new Error('The required work report worksheet is missing from the template.');
  }

  // Calculate last day of month
  const lastDay = new Date(year, month, 0).getDate();
  const mm = String(month).padStart(2, '0');
  const dd = String(lastDay).padStart(2, '0');
  sheet.getCell('B2').value = `Tháng 01/${mm}/${year} - ${dd}/${mm}/${year}`;

  // Extract template row styles (columns 2..10, B..J)
  const styles = {
    4: [2, 3, 4, 5, 6, 7, 8, 9, 10].map((c) => JSON.parse(JSON.stringify(sheet.getRow(4).getCell(c).style || {}))),
    5: [2, 3, 4, 5, 6, 7, 8, 9, 10].map((c) => JSON.parse(JSON.stringify(sheet.getRow(5).getCell(c).style || {}))),
    6: [2, 3, 4, 5, 6, 7, 8, 9, 10].map((c) => JSON.parse(JSON.stringify(sheet.getRow(6).getCell(c).style || {}))),
  };

  const headers = [2, 3, 4, 5, 6, 7, 8, 9, 10].map((c) => sheet.getRow(5).getCell(c).value);
  const rowHeights = {
    4: sheet.getRow(4).height,
    5: sheet.getRow(5).height,
    6: sheet.getRow(6).height,
  };

  // Clear template rows 4, 5, 6
  for (let r = 4; r <= 6; r++) {
    const row = sheet.getRow(r);
    for (let c = 2; c <= 10; c++) {
      row.getCell(c).value = null;
    }
  }

  let nextRow = 4;

  function writeRow(values, styleRow, hyperlink = true) {
    const row = sheet.getRow(nextRow);
    if (rowHeights[styleRow]) {
      row.height = rowHeights[styleRow];
    }
    for (let i = 0; i < values.length; i++) {
      const col = i + 2;
      const cell = row.getCell(col);
      cell.style = JSON.parse(JSON.stringify(styles[styleRow][i]));
      const val = values[i];

      if (styleRow === 6) {
        if ((col === 3 || col === 4 || col === 5) && val instanceof Date) {
          cell.value = val;
          cell.numFmt = 'dd/mm/yyyy';
        } else if (hyperlink && col === 2 && typeof val === 'string' && (val.startsWith('https://') || val.startsWith('http://'))) {
          cell.value = { text: val, hyperlink: val };
        } else {
          cell.value = val !== undefined ? val : null;
        }
      } else {
        cell.value = val !== undefined ? val : null;
      }
    }
    nextRow++;
  }

  function writeData(taskRows) {
    for (const item of taskRows) {
      const parseDate = (d) => (d ? parseMonthDayYear(d) : null);
      const parseNum = (n) => (n !== '' && n !== null && n !== undefined && !Number.isNaN(Number(n)) ? Number(n) : null);

      const values = [
        item.Type === 'MANUAL' ? item.Title : item.Url || null,
        parseDate(item['Start date']),
        parseDate(item['Due date']),
        parseDate(item['Closed date']),
        parseNum(item.Estimate),
        parseNum(item.Spent),
        parseNum(item['Reopen count']) ?? 0,
        item['Task Type'] || DEFAULT_TASK_TYPE,
        item.Progress || DEFAULT_PROGRESS,
      ];
      writeRow(values, 6, item.Type !== 'MANUAL');
    }
  }

  for (const block of projectBlocks) {
    if (!block.tasks.length) continue;
    // Project title row
    writeRow([projectName(block.project), null, null, null, null, null, null, null, null], 4);
    // Table header row
    writeRow(headers, 5);
    // Task data rows
    writeData(block.tasks);
    // Blank separator
    nextRow++;
  }

  // Calculate formula ranges for project tasks
  const lastTaskRow = Math.max(nextRow - 1, 6);
  const taskTypes = `I6:I${lastTaskRow}`;

  sheet.getCell('M6').value = { formula: `COUNTIF(${taskTypes},"Kế hoạch")` };
  sheet.getCell('M7').value = { formula: `COUNTIF(${taskTypes},"Phát sinh")` };
  sheet.getCell('M5').value = { formula: 'M6+M7' };
  sheet.getCell('M9').value = { formula: `SUM(F6:F${lastTaskRow})` };
  sheet.getCell('M10').value = { formula: `SUM(G6:G${lastTaskRow})` };
  sheet.getCell('M11').value = { formula: 'M10-M12' };
  sheet.getCell('M12').value = { formula: `SUMIF(${taskTypes},"Phát sinh",G6:G${lastTaskRow})` };

  const criteria = [
    [13, 'C', ''],
    [14, 'D', ''],
    [15, 'F', ''],
    [16, 'G', ''],
    [17, 'J', 'Đúng hạn'],
    [18, 'J', 'Trễ hạn'],
    [19, 'H', '0'],
    [20, 'H', '>0'],
  ];

  for (const [cellRow, col, crit] of criteria) {
    const valRange = `${col}6:${col}${lastTaskRow}`;
    const formulaStr = `COUNTIFS(${taskTypes},"Kế hoạch",${valRange},"${crit}")+COUNTIFS(${taskTypes},"Phát sinh",${valRange},"${crit}")`;
    sheet.getCell(cellRow, 13).value = { formula: formulaStr };
  }

  // Wrap KPI calculation formulas with IFERROR(..., 0)
  for (const r of [24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36]) {
    const cell = sheet.getCell(`M${r}`);
    const originalFormula = cell.value?.formula || cell.formula;
    if (originalFormula) {
      cell.value = { formula: `IFERROR(${originalFormula},0)` };
    }
  }

  // Summarize leave in the scoring sheet explanation.
  if (offEntries && offEntries.length > 0) {
    const scoring = workbook.getWorksheet('Chấm điểm KPI');
    if (scoring) {
      const reasons = new Map();
      for (const off of offEntries) {
        const reason = off.Task || 'OFF';
        if (!reasons.has(reason)) reasons.set(reason, {hours: 0, dates: new Set()});
        const group = reasons.get(reason);
        group.hours += Number(off.Spent) || 0;
        const date = parseMonthDayYear(off.Start_date);
        if (date) group.dates.add(`${String(date.getUTCDate()).padStart(2, '0')}/${String(date.getUTCMonth() + 1).padStart(2, '0')}`);
      }
      const lines = [...reasons].map(([reason, group], index) =>
        `${index + 1}. ${reason} ${Number(group.hours.toFixed(8))}h (${[...group.dates].sort().join(', ')})`);
      const cell = scoring.getCell('A53');
      cell.value = lines.join('\n');
      cell.alignment = {...cell.alignment, wrapText: true, vertical: 'top'};
      const textLines = cell.value.split('\n').reduce((total, line) => total + Math.max(1, Math.ceil(line.length / 100)), 0);
      scoring.getRow(53).height = Math.max(scoring.getRow(53).height || 0, textLines * 18 + 12);
    }
  }

  workbook.calcProperties.fullCalcOnLoad = true;
  return await workbook.xlsx.writeBuffer();
}
