# gmake, not BSD make.
.PHONY: help deps build gate static unit selftest risk serve plan clean
help:
	@echo "deps build gate static unit selftest risk serve plan clean"
deps:
	npm ci
build:
	node build.mjs
gate:
	node gate.mjs
static:
	node gate.mjs --through unit
unit:
	node --test 'test/*.test.mjs'
risk:
	node gates/risk.mjs --pr $(pr)
selftest:
	node selftest.mjs
serve: build
	node serve.mjs
plan:
	node fault-plan.mjs $(or $(seed),1) $(or $(n),5)
clean:
	rm -rf dist .selftest test-results playwright-report
