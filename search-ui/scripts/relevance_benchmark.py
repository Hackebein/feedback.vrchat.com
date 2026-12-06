"""Replay the feedback relevance benchmark against the public search routes."""

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
from urllib.parse import urlencode


MANIFEST = Path(__file__).with_name("relevance_benchmark_cases.json")
DEPTH = 30


def fetch(url, body=None):
    curl = shutil.which("curl.exe") or shutil.which("curl")
    if not curl:
        raise RuntimeError("The benchmark requires curl.")
    command = [curl, "-fsS", "--max-time", "25", url]
    data = None
    if body is not None:
        command.extend(["-H", "Content-Type: application/json", "--data-binary", "@-"])
        data = json.dumps(body).encode("utf-8")
    return json.loads(subprocess.run(command, input=data, capture_output=True, check=True).stdout)


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write(path, data):
    output = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    if path:
        path.write_text(output, encoding="utf-8")
    else:
        print(output, end="")


def cases(scope="all"):
    entries = read(MANIFEST)["cases"]
    return [entry for entry in entries if scope == "all" or entry["split"] == scope]


def manifest_hash():
    canonical = json.dumps(read(MANIFEST), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def website_request(query):
    return {"indexName": "feedback-posts_relevance_desc",
            "params": {"query": query, "page": 0, "hitsPerPage": DEPTH, "facets": [],
                       "attributesToRetrieve": ["post_id", "title", "board", "urlName"]}}


def reference_rank(hits, target):
    return next((i for i, hit in enumerate(hits, 1) if hit["key"] == target), None)


def capture(args):
    url = args.url.rstrip("/")
    queries = cases(args.scope)
    for _ in range(3):
        index = fetch(url + "/api/index")["index"]
        rows = []
        parity_count = 0
        for offset in range(0, len(queries), 5):
            batch = queries[offset:offset + 5]
            response = fetch(url + "/api/search", [website_request(case["q"]) for case in batch])
            for case, result in zip(batch, response["results"], strict=True):
                hits = [{"id": hit["post_id"], "title": hit["title"], "key": hit["board"]["urlName"] + "/" + hit["urlName"]}
                        for hit in result["hits"]]
                total = result["nbHits"]
                if len(hits) != min(total, DEPTH):
                    raise RuntimeError(f"Unexpected result depth for {case['id']}.")
                if args.agent:
                    params = urlencode({"q": case["q"], "limit": 20, "page": 0})
                    agent = fetch(url + "/api/agent/search?" + params)
                    if agent["nbHits"] != total or [h["post_id"] for h in agent["hits"]] != [h["id"] for h in hits[:20]]:
                        raise RuntimeError(f"Website and agent results diverge for {case['id']}.")
                    parity_count += 1
                rows.append({"id": case["id"], "q": case["q"], "total": total,
                             "reference_rank": reference_rank(hits, case["target"]), "hits": hits})
        if fetch(url + "/api/index")["index"] == index:
            break
    else:
        raise RuntimeError("The backing index changed during each capture.")
    write(args.output, {"checked_utc": datetime.now(timezone.utc).isoformat(), "index": index,
                        "manifest_sha256": manifest_hash(), "depth": DEPTH, "agent_parity_count": parity_count, "cases": rows})


def counts(rows):
    ranks = [row["reference_rank"] for row in rows if row["reference_rank"] is not None]
    return {"queries": len(rows), "first": ranks.count(1), "top5": sum(rank <= 5 for rank in ranks),
            "top10": sum(rank <= 10 for rank in ranks), "top30": len(ranks),
            "mrr10": round(sum(1 / rank for rank in ranks if rank <= 10) / max(1, len(rows)), 5),
            "zero_results": sum(row["total"] == 0 for row in rows)}


def matching_captures(args):
    baseline, candidate = read(args.baseline), read(args.candidate)
    if baseline["manifest_sha256"] != manifest_hash() or candidate["manifest_sha256"] != manifest_hash():
        raise RuntimeError("Both captures must use the current benchmark manifest.")
    if candidate["index"] != baseline["index"] and not args.allow_index_change:
        raise RuntimeError("The backing index differs between captures.")
    before = {row["id"]: row for row in baseline["cases"]}
    after = {row["id"]: row for row in candidate["cases"]}
    pairs = []
    for case in cases(args.scope):
        old, new = before[case["id"]], after[case["id"]]
        if old["q"] != case["q"] or new["q"] != case["q"]:
            raise RuntimeError(f"The query changed for {case['id']}.")
        pairs.append((case, old, new))
    return baseline["index"], candidate["index"], pairs


def compare(args):
    before_index, after_index, pairs = matching_captures(args)
    comment_rows = [pair for pair in pairs if "comment" in pair[0]]
    groups = {"all": pairs, "en": [r for r in pairs if r[0]["language"] == "en"],
              "ja": [r for r in pairs if r[0]["language"] == "ja"], "comment": comment_rows}
    comment_losses = []
    for case, old, new in comment_rows:
        left, right = old["reference_rank"], new["reference_rank"]
        if left is not None and (right is None or left <= 10 < right):
            comment_losses.append({"id": case["id"], "before": left, "after": right})
    write(args.output, {
        "before_index": before_index, "after_index": after_index, "scope": args.scope,
        "groups": {name: {"before": counts([r[1] for r in group]), "after": counts([r[2] for r in group])}
                   for name, group in groups.items()},
        "comment_losses": comment_losses,
        "rank_changes": [{"id": case["id"], "target": case["target"], "before": old["reference_rank"],
                          "after": new["reference_rank"]} for case, old, new in pairs
                         if old["reference_rank"] != new["reference_rank"]],
    })


def pool(args):
    before_index, after_index, pairs = matching_captures(args)
    review = []
    for case, old, new in pairs:
        left, right = old["hits"][:5], new["hits"][:5]
        if [hit["key"] for hit in left] == [hit["key"] for hit in right]:
            continue
        titles = {hit["key"]: hit["title"] for hit in left + right}
        titles[case["target"]] = case["title"]
        order = sorted(titles, key=lambda key: hashlib.sha256(f"{case['id']}/{key}".encode()).digest())
        review.append({"id": case["id"], "q": case["q"], "intent": case["intent"], "target": case["target"],
                       "docs": [{"key": key, "title": titles[key]} for key in order]})
    write(args.output, {"before_index": before_index, "after_index": after_index, "cases": review})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    request = commands.add_parser("capture", help="Record a search gateway's results through rank 30")
    request.add_argument("--url", required=True)
    request.add_argument("--agent", action="store_true", help="Compare agent totals and first-page order")
    for name in ("compare", "pool"):
        command = commands.add_parser(name, help="Compare captures" if name == "compare" else "Prepare a blinded top-five review")
        command.add_argument("baseline", type=Path)
        command.add_argument("candidate", type=Path)
        command.add_argument("--allow-index-change", action="store_true", help="Accept index drift in a live rollout comparison")
    for command in commands.choices.values():
        command.add_argument("--scope", choices=["all", "development", "holdout"], default="all")
        command.add_argument("--output", type=Path)
    args = parser.parse_args()
    {"capture": capture, "compare": compare, "pool": pool}[args.action](args)


if __name__ == "__main__":
    main()
