"""Unit tests for post transforms and bulk indexing."""

from __future__ import annotations

import json
import unittest

from opensearchpy.exceptions import TransportError

import opensearch_bulk

BUG_REPORTS_ID = "58c62f2b3cf8f8367753b2f0"

QUEST_TEMPLATE = (
    "cant load actual avis\n\n"
    "Details\n\n"
    "- Category: Performance\n\n"
    "- Frequency: Once\n\n"
    "---\n\n"
    "platform: Quest (platform: Android - Quest, store: Oculus, headset: Oculus Quest 2)\n\n"
    "rawPlatform: Android\n\n"
    "clientVersion: 2026.3.1-1886-a268441585-Release\n\n"
    "unityVersion: 2022.3.22f2-DWR\n\n"
    "In-Client Report\n\n"
    "---\n\n"
    "**Log file:** [output_log_2026-08-13_20-20-59.txt]"
    "(https://api.vrchat.cloud/api/1/file/file_abc/1/file)"
)

TEMPLATE_NO_LOG = (
    "nameplate missing\n\n"
    "Details\n\n"
    "- Category: User Interface\n\n"
    "- Frequency: Once\n\n"
    "---\n\n"
    "platform: PC (platform: Windows, store: Steam, headset: None)\n\n"
    "rawPlatform: WindowsPlayer\n\n"
    "clientVersion: 2026.3.1-1885-81193b80fa-Release\n\n"
    "unityVersion: 6000.0.60f1-DWR\n\n"
    "In-Client Report"
)

MARKER_ONLY = "i just bought the electric pulse profile bundle\n\nIn-Client Report"
UNRELATED = "Avatars fail to load after teleporting between worlds."


def _post(
    *,
    details: str,
    board_url: str = "bug-reports",
    board_id: str = BUG_REPORTS_ID,
    board_name: str = "Bug Reports",
    ai_categories: list[str] | None = None,
) -> dict:
    return {
        "_id": "post123",
        "title": "no avi load",
        "details": details,
        "urlName": "no-avi-load",
        "boardID": board_id,
        "board": {
            "_id": board_id,
            "name": board_name,
            "urlName": board_url,
        },
        "aiCategories": list(ai_categories or []),
    }


class TransformPostAuthorFacetTest(unittest.TestCase):
    def test_missing_names_keep_the_source_author_and_get_a_single_bucket(self) -> None:
        for fields in ({}, {"author": None}, {"author": {}}, {"author": {"name": None}},
                       {"author": {"name": ""}}, {"author": {"name": " \t\u00a0"}}):
            with self.subTest(fields=fields):
                doc = opensearch_bulk.transform_post({**_post(details=UNRELATED), **fields})
                assert doc is not None
                self.assertEqual(doc["postAuthorFacet"], "No author")
                self.assertEqual("author" in doc, "author" in fields)
                self.assertEqual(doc.get("author"), fields.get("author"))
                self.assertNotIn("No author", doc["combined_text"])

    def test_a_display_name_equal_to_the_label_is_a_distinct_bucket(self) -> None:
        for name in ("No author", "/No author", " Alice "):
            with self.subTest(name=name):
                doc = opensearch_bulk.transform_post({**_post(details=UNRELATED), "author": {"name": name}})
                assert doc is not None
                self.assertEqual(doc["postAuthorFacet"], f"/{name}")
                self.assertEqual(doc["author"], {"name": name})
                self.assertTrue(doc["combined_text"].endswith(name.strip()))


class TransformVirtualInClientBoardTest(unittest.TestCase):
    def test_template_with_log_remaps_name_and_ids_keeps_url(self) -> None:
        doc = opensearch_bulk.transform_post(_post(details=QUEST_TEMPLATE))
        assert doc is not None
        self.assertEqual(doc["board"]["name"], opensearch_bulk.IN_CLIENT_BOARD_NAME)
        self.assertEqual(doc["board"]["_id"], opensearch_bulk.IN_CLIENT_BOARD_ID)
        self.assertEqual(doc["boardID"], opensearch_bulk.IN_CLIENT_BOARD_ID)
        self.assertEqual(doc["board"]["urlName"], "bug-reports")

    def test_template_without_log_file_remaps(self) -> None:
        doc = opensearch_bulk.transform_post(_post(details=TEMPLATE_NO_LOG))
        assert doc is not None
        self.assertEqual(doc["board"]["name"], opensearch_bulk.IN_CLIENT_BOARD_NAME)
        self.assertEqual(doc["board"]["urlName"], "bug-reports")
        self.assertEqual(doc["boardID"], opensearch_bulk.IN_CLIENT_BOARD_ID)

    def test_marker_without_template_stays(self) -> None:
        doc = opensearch_bulk.transform_post(_post(details=MARKER_ONLY))
        assert doc is not None
        self.assertEqual(doc["board"]["name"], "Bug Reports")
        self.assertEqual(doc["board"]["_id"], BUG_REPORTS_ID)
        self.assertEqual(doc["boardID"], BUG_REPORTS_ID)
        self.assertEqual(doc["board"]["urlName"], "bug-reports")

    def test_already_in_client_board_keeps_url(self) -> None:
        src = _post(
            details=QUEST_TEMPLATE,
            board_url="client-bug-reporting",
            board_id=opensearch_bulk.IN_CLIENT_BOARD_ID,
            board_name=opensearch_bulk.IN_CLIENT_BOARD_NAME,
        )
        doc = opensearch_bulk.transform_post(src)
        assert doc is not None
        self.assertEqual(doc["board"]["name"], opensearch_bulk.IN_CLIENT_BOARD_NAME)
        self.assertEqual(doc["board"]["urlName"], "client-bug-reporting")
        self.assertEqual(doc["board"]["_id"], opensearch_bulk.IN_CLIENT_BOARD_ID)
        self.assertEqual(doc["boardID"], opensearch_bulk.IN_CLIENT_BOARD_ID)

    def test_unrelated_bug_report_unchanged(self) -> None:
        doc = opensearch_bulk.transform_post(_post(details=UNRELATED))
        assert doc is not None
        self.assertEqual(doc["board"]["name"], "Bug Reports")
        self.assertEqual(doc["board"]["_id"], BUG_REPORTS_ID)
        self.assertEqual(doc["boardID"], BUG_REPORTS_ID)
        self.assertEqual(doc["board"]["urlName"], "bug-reports")
        self.assertEqual(doc["tags"], [])

    def test_unmapped_localized_category_remaps(self) -> None:
        details = TEMPLATE_NO_LOG.replace("User Interface", "유저 인터페이스")
        doc = opensearch_bulk.transform_post(_post(details=details))
        assert doc is not None
        self.assertEqual(doc["board"]["name"], opensearch_bulk.IN_CLIENT_BOARD_NAME)
        self.assertEqual(doc["boardID"], opensearch_bulk.IN_CLIENT_BOARD_ID)
        cats = doc["tags"]
        self.assertFalse(any(c.startswith("inclient.category.") for c in cats))
        self.assertIn("inclient.frequency.once", cats)
        self.assertIn("inclient.report", cats)


class TransformInClientTagsTest(unittest.TestCase):
    def test_indexes_archived_classification_as_tags(self) -> None:
        source = _post(details=UNRELATED, ai_categories=["groups.calendar"])
        doc = opensearch_bulk.transform_post(source)
        assert doc is not None
        self.assertEqual(doc["tags"], ["groups.calendar"])
        self.assertNotIn("aiCategories", doc)
        self.assertEqual(source["aiCategories"], ["groups.calendar"])

    def test_merges_location_and_inclient_tags(self) -> None:
        doc = opensearch_bulk.transform_post(
            _post(
                details=QUEST_TEMPLATE,
                ai_categories=["avatars.upload-performance"],
            )
        )
        assert doc is not None
        cats = doc["tags"]
        self.assertIn("avatars.upload-performance", cats)
        self.assertIn("loc.standalone-vr", cats)
        self.assertIn("platforms.standalone-vr.quest", cats)
        self.assertIn("inclient.category.performance", cats)
        self.assertIn("inclient.frequency.once", cats)
        self.assertIn("inclient.platform.quest", cats)
        self.assertIn("inclient.headset.oculus-quest-2", cats)
        self.assertIn("inclient.report", cats)

    def test_does_not_duplicate_existing_location(self) -> None:
        doc = opensearch_bulk.transform_post(
            _post(
                details=QUEST_TEMPLATE,
                ai_categories=["loc.standalone-vr", "platforms.standalone-vr.quest"],
            )
        )
        assert doc is not None
        cats = doc["tags"]
        self.assertEqual(cats.count("loc.standalone-vr"), 1)
        self.assertEqual(cats.count("platforms.standalone-vr.quest"), 1)

    def test_pc_template_adds_pc_location(self) -> None:
        doc = opensearch_bulk.transform_post(_post(details=TEMPLATE_NO_LOG))
        assert doc is not None
        cats = doc["tags"]
        self.assertIn("loc.pc-client", cats)
        self.assertIn("platforms.pc.steam", cats)
        self.assertIn("inclient.category.user-interface", cats)
        self.assertNotIn("loc.standalone-vr", cats)


class _Serializer:
    def dumps(self, data: object) -> str:
        return json.dumps(data, separators=(",", ":"), default=str)


class _FakeClient:
    def __init__(self, fail_status: int | None = None, failures: int = 0) -> None:
        self.bodies: list[str] = []
        self.calls = 0
        self.fail_status = fail_status
        self.failures = failures
        self.transport = type("T", (), {"serializer": _Serializer()})()

    def bulk(self, body: str, **_kwargs: object) -> dict[str, object]:
        self.calls += 1
        if self.fail_status is not None and self.calls <= self.failures:
            raise TransportError(self.fail_status, "circuit_breaking_exception", {})
        self.bodies.append(body)
        lines = [line for line in body.split("\n") if line]
        items = [{"index": {"status": 201}} for _ in range(len(lines) // 2)]
        return {"errors": False, "items": items}


def _actions(count: int, payload: int) -> list[dict[str, object]]:
    return [
        {
            "_index": "feedback-posts",
            "_id": str(i),
            "_op_type": "index",
            "_source": {"post_id": str(i), "details": "x" * payload},
        }
        for i in range(count)
    ]


class BulkChunkTests(unittest.TestCase):
    def test_requests_stay_within_count_and_bytes(self) -> None:
        client = _FakeClient()
        n_ok = opensearch_bulk.bulk_index(
            client,
            _actions(5, 400),
            chunk_size=2,
            max_chunk_bytes=900,
            max_retries=0,
        )
        self.assertEqual(n_ok, 5)
        self.assertGreater(len(client.bodies), 1)
        for body in client.bodies:
            lines = [line for line in body.split("\n") if line]
            self.assertLessEqual(len(lines) // 2, 2)
            self.assertLessEqual(len(body.encode("utf-8")), 900)

    def test_retries_429_then_indexes(self) -> None:
        client = _FakeClient(fail_status=429, failures=1)
        n_ok = opensearch_bulk.bulk_index(
            client,
            _actions(3, 8),
            chunk_size=10,
            max_chunk_bytes=1_000_000,
            max_retries=2,
            initial_backoff=0,
            max_backoff=0,
        )
        self.assertEqual(n_ok, 3)
        self.assertEqual(client.calls, 2)

    def test_other_status_is_not_retried(self) -> None:
        client = _FakeClient(fail_status=500, failures=1)
        with self.assertRaises(TransportError):
            opensearch_bulk.bulk_index(
                client,
                _actions(2, 8),
                chunk_size=10,
                max_chunk_bytes=1_000_000,
                max_retries=3,
                initial_backoff=0,
                max_backoff=0,
            )
        self.assertEqual(client.calls, 1)


if __name__ == "__main__":
    unittest.main()
