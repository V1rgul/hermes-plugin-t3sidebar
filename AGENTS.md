# Agent notes

See [docs/development.md](docs/development.md), in particular [Testing a change](docs/development.md#testing-a-change).

## Test on the running Hermes version

Test in the Webapp container on the same Hermes version as the one installed on this machine. `tools/test-webapp/t3webapp.sh` does so by itself; do not pin `T3WEBAPP_IMAGE` except to reproduce a bug on another version, and name the version tested when reporting.

## Performance regression gate

Before committing a change that can affect runtime cost, run `npm run perf` then `npm run perf:backend` against the revision before the change, one after the other (concurrent runs skew timings). A failing gate blocks the commit; an improvement beyond noise is re-recorded with `--update-budgets` and committed with the change. Comment-, doc- and test-only changes do not need it. Details: [Performance regression benchmarks](docs/development.md#performance-regression-benchmarks).

## Protected catalog branch

The Hermes plugin catalogue points to `catalog`. Do not delete the local or remote branch.
