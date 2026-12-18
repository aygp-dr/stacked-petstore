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

# The mock merge queue (queue/, docs/queue-model.md). No dependencies beyond node and git.
.PHONY: queue-test queue-selftest queue-lint queue-status scenario-local scenario-dry-run
queue-test:
	node queue/test.mjs $(case)
queue-selftest:
	node queue/selftest.mjs $(fault)
queue-lint:
	node queue/lint-workflows.mjs
queue-status:
	node queue/driver.mjs status
scenario-local:
	node queue/scenario.mjs --seed $(or $(seed),7) --n $(or $(n),12) --pairs $(or $(pairs),1) --local
scenario-dry-run:
	node queue/scenario.mjs --seed $(or $(seed),7) --n $(or $(n),12) --pairs $(or $(pairs),1) --dry-run
