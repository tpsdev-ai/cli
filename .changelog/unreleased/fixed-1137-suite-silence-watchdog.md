- **The suite runner kills and names a suite that prints nothing for 180 s, and passes a
  cancel signal on to the suite's process group.**
  The no-output watchdog prints the last output line and the processes in the suite's
  process group, then SIGKILLs that group; TPS_TEST_SILENCE_MS can only lower the limit.
  If the suite's output does not close within 2 s of that kill, the launcher exits 1.
  SIGINT, SIGTERM and SIGHUP are forwarded to that group before the launcher exits. A
  green run's longest output gap is 16.3 s, so 180 s is more than 10x margin.
