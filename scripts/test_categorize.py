import unittest
from unittest.mock import Mock, patch

import categorize


class ArchiveTagsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.post = {
            "_id": "calendar-request",
            "title": "Add a group event calendar",
            "details": "Let group members browse upcoming events in one calendar.",
        }
        self.tree = {"raw": {"taxonomyVersion": categorize.taxonomy_version()}}

    def test_classifier_carries_forward_archived_tags(self) -> None:
        classified = self.post.copy()
        refreshed = self.post.copy()
        with patch.object(categorize, "_run_classify", return_value=(["groups.calendar"], None)) as classify:
            categorize.apply_ai_tags(classified, "feature-requests", None, self.tree, None, "test-key")
            categorize.apply_ai_tags(refreshed, "feature-requests", classified, self.tree, None, "test-key")

        classify.assert_called_once()
        self.assertEqual(classified["tags"], ["groups.calendar"])
        self.assertEqual(refreshed, classified)

    def test_parallel_classifier_writes_archived_tags(self) -> None:
        write_post = Mock()
        with patch.object(categorize, "_run_classify", return_value=(["groups.calendar"], None)):
            result = categorize.run_ai_tag_jobs(
                [(self.post, "feature-requests", None)],
                tree=self.tree,
                system_prompt=None,
                api_key="test-key",
                workers=1,
                write_fn=write_post,
            )

        self.assertEqual(result, (1, False))
        write_post.assert_called_once_with("feature-requests", self.post)
        self.assertEqual(self.post["tags"], ["groups.calendar"])
