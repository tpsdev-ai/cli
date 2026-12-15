- **`tps mail check` reports a `dlq/` listing failure and continues.** One
  diagnostic line names the failure, the `new/` promotion and `cur/` lease sweep
  still run, and the check returns the messages it delivered. Such a check runs
  no automatic GC; a later check with a listable `dlq/` does.
