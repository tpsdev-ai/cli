- **`tps mail check` reports a `dlq/` listing failure and continues.** One
  diagnostic line names the failure, the `new/` promotion and `cur/` lease sweep
  still run, and the check returns the messages it delivered. Automatic GC
  resumes on a later check with a successful listing and no throwing promotions.
