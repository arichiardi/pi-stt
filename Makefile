# Makefile for @ar-llm/pi-stt.
#
# Development:
#   make test        - run the test suite (node --test)
#   make test-watch  - run the test suite in watch mode
#   make typecheck   - tsc --noEmit. Pre-existing type errors exist (stale
#                      local pi types); the test suite is the source of truth
#   make pack        - dry-run pack (npm pack --dry-run)
#
# Publishing (prompts for 2FA):
#   1. Bump the version in package.json
#   2. make publish              - publishes to npm (access is public via
#                                  publishConfig in package.json)
#
# Note: `npm stage publish` was tried first and the registry rejects it for
# this account (402 "You must sign up for private packages"), so this
# package publishes with the plain flow.
#
# Run `make help` for the full target list.

NAME := @ar-llm/pi-stt

.PHONY: help test test-watch typecheck pack publish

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

# Publishes to npm with the public access from publishConfig. Remembers the
# 2FA prompt; remember to bump the version in package.json first!
publish: ## Publish the package to npm (2FA prompt)
	@echo "==> Publishing $(NAME) to npm"
	@npm publish
	@echo
	@echo "==> Verify:  npm view $(NAME) version"
