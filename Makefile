# gmake, not BSD make.
.PHONY: help deps build gate selftest serve plan clean
help:
	@echo "deps build gate selftest serve plan clean"
deps:
	npm ci
build:
	node build.mjs
gate:
	node gate.mjs
selftest:
	node selftest.mjs
serve: build
	node serve.mjs
plan:
	node fault-plan.mjs $(or $(seed),1) $(or $(n),5)
clean:
	rm -rf dist .selftest test-results playwright-report
