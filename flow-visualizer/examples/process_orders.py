"""Sample argparse-driven script for exercising run_with_flow's args passthrough."""

import argparse


def load_orders():
    return [
        {"id": "o-001", "total": 120.0},
        {"id": "o-002", "total": 340.5},
        {"id": "o-003", "total": 89.9},
        {"id": "o-004", "total": 415.25},
        {"id": "o-005", "total": 62.0},
        {"id": "o-006", "total": 230.75},
    ]


def process(orders, limit, dry_run):
    selected = orders[:limit]
    total = round(sum(order["total"] for order in selected), 2)
    print(f"{len(selected)} orders, total {total} (dry-run: {dry_run})")
    return {"count": len(selected), "total": total, "dryRun": dry_run}


def main():
    parser = argparse.ArgumentParser(description="Process sample orders.")
    parser.add_argument("--limit", type=int, default=3)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    return process(load_orders(), args.limit, args.dry_run)


if __name__ == "__main__":
    main()
