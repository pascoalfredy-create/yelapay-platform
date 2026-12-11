#!/bin/bash
set -e
pnpm install --frozen-lockfile
# Convert old data (candongueiro/kupapata, …) before push adds the new constraints.
pnpm run db:migrate:deploy
pnpm --filter db push
