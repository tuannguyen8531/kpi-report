import unittest
from datetime import datetime, timezone
from unittest.mock import Mock, patch

from kpi_report.gitlab import GraphQLClient


def event(event_id, local_time, state="opened"):
    stamp = datetime.fromisoformat(local_time).astimezone(timezone.utc)
    return {"id": event_id, "created_at": stamp.isoformat(), "state": state}


class ReopenTest(unittest.TestCase):
    def test_paginated_local_month_and_missing_history(self):
        client = GraphQLClient("https://gitlab.example.com", "test")
        first = Mock(status_code=200, headers={"X-Next-Page": "2"})
        first.json.return_value = [
            event(1, "2026-09-30T23:59:59"), event(2, "2026-10-01T00:00:00"),
            event(3, "2026-10-02", "closed"),
        ]
        last = Mock(status_code=200, headers={})
        last.json.return_value = [
            event(2, "2026-10-01"), event(4, "2026-10-31T23:59:59", "reopened"), event(5, "2026-11-01"),
        ]
        with patch.object(client.session, "get", side_effect=[first, last, first, Mock(status_code=403)]) as get:
            self.assertEqual(client.count_reopens("group/app", "12", "2026-10"), 2)
            self.assertEqual(get.call_args.args[0],
                             "https://gitlab.example.com/api/v4/projects/group%2Fapp/issues/12/resource_state_events")
            self.assertEqual(get.call_args.kwargs["params"]["page"], 2)
            self.assertEqual(client.count_reopens("group/app", "12", "2026-10"), 0)
