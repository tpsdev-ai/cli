- **The suite runner kills and names a suite that prints nothing for 180 s.**
  The no-output watchdog prints the last output line and the process tree, then
  SIGKILLs the suite's whole process group; TPS_TEST_SILENCE_MS can only lower
  the limit. A green run's longest output gap is 16.3 s, so 180 s is more than
  10x margin.
