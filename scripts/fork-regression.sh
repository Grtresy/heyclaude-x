#!/bin/sh
# Focused offline suites. Run from the repository root after installing both sets of dependencies.
set -eu
node --import tsx --test --test-concurrency=2 --test-reporter=spec \
  test/memory-model.test.ts test/server-memory-model.test.ts test/memory-v2-context.test.ts test/server-memory-v2.test.ts \
  test/project-context.test.ts test/server-projects.test.ts test/server-protocol.test.ts test/subagents.test.ts test/workspace-safety.test.ts test/server-resume.test.ts test/server-fork.test.ts
cd desktop
node --import tsx --import ./test/fixtures/host-path.mjs --test --test-concurrency=4 --test-reporter=spec \
  test/project-instructions.test.ts test/memory-v2-*.test.ts test/transcript-store.test.ts \
  test/project-evaluation.test.ts test/project-suggestions.test.ts test/project-review.test.ts test/project-references.test.ts test/project-session.test.ts test/project-delivery.test.ts test/project-brief.test.ts test/project-brief-load.ts test/project-history.test.ts test/project-decisions.test.ts test/project-updates.test.ts test/project-turn.test.ts test/project-retrieval.test.ts test/project-model.test.ts \
  test/project-watch.test.ts test/project-service.test.ts test/project-catalog.test.ts test/project-documents.test.ts test/project-index.test.ts \
  test/approval-dock.test.ts test/render-count.test.ts test/chat-workspaces.test.ts test/attach-files.test.ts test/attachment-store.test.ts test/share-inbox.test.ts test/workspace-import.test.ts test/document-preview.test.ts \
  test/drafts.test.ts test/ssh-targets.test.ts test/session-reader.test.ts test/session-peers.test.ts test/session-connection.test.ts test/scheduler.test.ts test/schedule-tools.test.ts test/workspace-scheduler.test.ts test/preview-session.test.ts
