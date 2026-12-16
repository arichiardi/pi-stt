# Makefile for @ar-llm/pi-stt (same staged workflow as the ar-llm monorepo).
#
# Development:
#   make test        - run the test suite (node --test)
#   make test-watch  - run the test suite in watch mode
#   make typecheck   - tsc --noEmit. Pre-existing type errors exist (stale
#                      local pi types); the test suite is the source of truth
#   make pack        - dry-run pack (npm pack --dry-run)
#
# Publishing (staged workflow - the final approval requires 2FA):
#   1. Bump the version in package.json
#   2. make publish              - stages the package, prints the stage ID
#   3. npm stage approve <id>    <- HUMAN ONLY, requires a 2FA token
#
# Run `make help` for the full target list.

NAME := @ar-llm/pi-stt

.PHONY: help test test-watch typecheck pack publish stage-list

help: ## Show available targets
	@echo "Available targets:"
	@grep -E '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | \
	  sed -E 's/^([a-zA-Z_-]+):.*## (.*)/  \1  \2/'

test: ## Run the test suite
	node --test "test/**/*.test.ts"

test-watch: ## Run the test suite in watch mode
	node --test --watch "test/**/*.test.ts"

typecheck: ## Typecheck (tsc --noEmit)
	npm run typecheck

pack: ## Dry-run pack
	npm pack --dry-run

stage-list: ## List all staged packages awaiting approval
	npm stage list

# Stages the package, then lists its stage ID so you can copy-paste it into
# `npm stage approve <id>` (human + 2FA).
# Remember to bump the version in package.json first!
publish: ## Stage the package for publishing (then approve with 2FA)
	@echo "==> Staging $(NAME)"
	@npm stage publish
	@echo
	@echo "Stage ID for $(NAME):"
	@npm stage list $(NAME)
	@echo "==> Next step:  npm stage approve <stage-id>   (requires 2FA)"
