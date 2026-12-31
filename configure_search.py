"""Create local private SearXNG settings once without modifying existing ones."""
from pathlib import Path
from secrets import token_hex

dst = Path(__file__).parent / "searxng" / "settings.yml"
dst.parent.mkdir(parents=True, exist_ok=True)
if dst.exists():
    print("Existing local settings preserved.")
else:
    dst.write_text(
        "use_default_settings:\n  engines:\n    keep_only:\n      - google images\n      - bing images\n"
        "search:\n  formats:\n    - html\n    - json\n"
        f"server:\n  secret_key: '{token_hex(32)}'\n"
        "  limiter: false\n  public_instance: false\n  image_proxy: false\n",
        encoding="utf-8",
    )
    print("Local SearXNG settings created. Start with docker compose up -d")
