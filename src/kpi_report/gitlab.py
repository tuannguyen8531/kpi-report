"""GitLab GraphQL API client with retry logic and proper error handling."""

import requests
from datetime import datetime
from urllib.parse import quote
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

from .constants import DEFAULT_TASK_TYPE

REQUEST_TIMEOUT = 30  # seconds


class GraphQLClient:
    """Client for querying GitLab's GraphQL API."""

    query_task = """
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
    """

    query_mr = """
    query($fullPath: ID!, $iid: String!) {
        project(fullPath: $fullPath) {
            mergeRequest(iid: $iid) {
                timeEstimate
            }
        }
    }
    """

    def __init__(self, url: str, token: str):
        self.url = f"{url}/api/graphql"
        self.rest_url = f"{url}/api/v4"
        self.session = self._create_session(token)

    @staticmethod
    def _create_session(token: str) -> requests.Session:
        """Create a requests session with retry logic and connection pooling."""
        session = requests.Session()
        session.headers.update({
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        })
        retries = Retry(
            total=3,
            backoff_factor=0.5,
            status_forcelist=[500, 502, 503, 504],
        )
        session.mount("https://", HTTPAdapter(max_retries=retries))
        session.mount("http://", HTTPAdapter(max_retries=retries))
        return session

    def execute_query(self, query: str, variables: dict | None = None) -> dict:
        """Execute a GraphQL query and return the response.

        Raises:
            requests.HTTPError: On non-2xx HTTP responses.
            RuntimeError: On GraphQL-level errors.
        """
        payload = {"query": query, "variables": variables}
        response = self.session.post(self.url, json=payload, timeout=REQUEST_TIMEOUT)
        response.raise_for_status()

        result = response.json()
        if "errors" in result:
            raise RuntimeError(f"GraphQL errors: {result['errors']}")
        return result

    def count_reopens(self, full_path: str, iid: str, report_month: str) -> int:
        """Count reopen events in the local report month, excluding initial creation."""
        url = (f"{self.rest_url}/projects/{quote(full_path, safe='')}"
               f"/issues/{quote(iid, safe='')}/resource_state_events")
        seen = set()
        count = 0
        page = 1
        try:
            while True:
                response = self.session.get(
                    url, params={"per_page": 100, "page": page},
                    timeout=REQUEST_TIMEOUT, allow_redirects=False,
                )
                if response.status_code != 200:
                    return 0
                events = response.json()
                if not isinstance(events, list):
                    return 0
                previous_size = len(seen)
                for event in events:
                    if event["id"] in seen:
                        continue
                    seen.add(event["id"])
                    if event["state"] in ("opened", "reopened"):
                        opened = datetime.fromisoformat(event["created_at"]).astimezone()
                        if opened.strftime("%Y-%m") == report_month:
                            count += 1
                next_page = response.headers.get("X-Next-Page")
                if next_page == "" or (next_page is None and len(events) < 100):
                    return count
                page += 1
                if len(seen) == previous_size or (next_page is not None and int(next_page) != page):
                    return 0
        except (requests.RequestException, ValueError, KeyError, TypeError, OverflowError):
            return 0

    def get_work_item(self, full_path: str, iid: str) -> dict:
        """Get work item details by project full path and item IID.

        Returns:
            Dict with keys: closed_date, start_date, due_date, estimate, task_type
            (values in MM/DD/YYYY format for dates, hours for estimate).
        """
        variables = {"fullPath": full_path, "iid": iid}
        result = self.execute_query(self.query_task, variables)

        work_item_info = {
            "closed_date": "",
            "start_date": "",
            "due_date": "",
            "estimate": "",
            "task_type": DEFAULT_TASK_TYPE,
        }

        try:
            work_item = ((result.get("data") or {}).get("namespace") or {}).get("workItem")
            if not work_item:
                return work_item_info

            if work_item.get("closedAt"):
                closed_dt = datetime.fromisoformat(
                    work_item["closedAt"].replace("Z", "+00:00")
                )
                work_item_info["closed_date"] = closed_dt.strftime("%m/%d/%Y")

            for widget in work_item.get("widgets", []):
                if "startDate" in widget or "dueDate" in widget:
                    if widget.get("startDate"):
                        start_dt = datetime.strptime(widget["startDate"], "%Y-%m-%d")
                        work_item_info["start_date"] = start_dt.strftime("%m/%d/%Y")
                    if widget.get("dueDate"):
                        due_dt = datetime.strptime(widget["dueDate"], "%Y-%m-%d")
                        work_item_info["due_date"] = due_dt.strftime("%m/%d/%Y")

                elif "timeEstimate" in widget and widget.get("timeEstimate"):
                    estimate_hours = widget["timeEstimate"] / 3600
                    work_item_info["estimate"] = f"{estimate_hours:.2f}"

            seen = set()
            while True:
                labels = next((widget["labels"] for widget in work_item.get("widgets", [])
                               if widget.get("labels")), {})
                if any(str(label.get("title") or "").strip().upper() == "UNPLANNED"
                       for label in labels.get("nodes", []) if label):
                    work_item_info["task_type"] = "Phát sinh"
                    break
                page = labels.get("pageInfo") or {}
                if not page.get("hasNextPage"):
                    break
                cursor = page.get("endCursor")
                if not cursor or cursor in seen:
                    raise RuntimeError("GitLab returned an invalid label pagination cursor.")
                seen.add(cursor)
                result = self.execute_query(self.query_task, {**variables, "labelsAfter": cursor})
                work_item = result["data"]["namespace"]["workItem"]

        except Exception as e:
            print(f"Error processing work item data: {e}")

        return work_item_info

    def get_merge_request(self, full_path: str, iid: str) -> dict:
        """Get merge request details by project full path and MR IID.

        Returns:
            Dict with key: estimate (in hours).
        """
        variables = {"fullPath": full_path, "iid": iid}
        result = self.execute_query(self.query_mr, variables)

        mr_info = {"estimate": ""}

        try:
            mr = ((result.get("data") or {}).get("project") or {}).get("mergeRequest")
            if not mr:
                return mr_info
            if mr.get("timeEstimate"):
                estimate_hours = mr["timeEstimate"] / 3600
                mr_info["estimate"] = f"{estimate_hours:.2f}"

        except Exception as e:
            print(f"Error processing merge request data: {e}")

        return mr_info
