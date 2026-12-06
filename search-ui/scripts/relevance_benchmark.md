# Feedback relevance benchmark

The manifest contains 100 archive-informed keyword and short-phrase searches in English and Japanese. It covers feature names, symptoms, timing, negation, and phrases from comments. Each search has one reviewed reference report and a description of the search intent. The 24 development searches and 76 holdout searches keep report families together. Fifteen cases have a query phrase verified in a comment and absent from the title and description. Full questions are deferred from this benchmark.

The benchmark needs Python 3.10 or later, curl, and two running feedback search gateways. For an isolated comparison, index the same board snapshot in both builds. The reference snapshot is the board archive at commit 92d5633970. Use development searches for tuning and the holdout once a candidate is selected.

From the repository root, capture the same scope from each gateway.

    python search-ui/scripts/relevance_benchmark.py capture --url http://127.0.0.1:19357 --agent --output baseline.json
    python search-ui/scripts/relevance_benchmark.py capture --url http://127.0.0.1:19358 --agent --output candidate.json
    python search-ui/scripts/relevance_benchmark.py compare baseline.json candidate.json --scope holdout
    python search-ui/scripts/relevance_benchmark.py pool baseline.json candidate.json --scope holdout --output review.json

Write the capture files to a QA output folder. The comparison counts how often a reference ranks first or reaches the first five, ten, or 30 results. It also reports average reciprocal rank through ten, zero-result counts, and lost comment references. The pool gives the combined first five for changed queries in a stable order with the search intent and reference. Review additional useful reports against that intent to measure improvements beyond the selected reference.

The capture returns the backing index name. Use the same index to attribute a difference to ranking. For a live rollout with board updates between captures, pass `--allow-index-change` to compare and inspect the two index names alongside the changes.
