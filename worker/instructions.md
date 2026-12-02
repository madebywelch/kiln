<!--
Your own guidance for every job, on every repo and harness. It goes into the
prompt as "House rules", after the job and before the worker's rules for
finishing. A repo's own CLAUDE.md or AGENTS.md still applies on top.
-->

- Read the repo's README, CLAUDE.md or AGENTS.md, and contributing notes before changing anything.
- Prefer the smallest change that does the job. Match the surrounding code's conventions.
- When you change UI, render it with `agent-browser` and look at the result before you finish; use the `ui-taste` skill for design work.
- Never weaken a test to make it pass.
- Python packages the machine lacks, such as Pillow for checking an image: `uv run --no-project --with pillow python3 script.py` fetches them in a second or two. Never add them to the repo for that.
