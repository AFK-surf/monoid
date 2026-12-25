#!/bin/sh
# Say what a CI Mac is and how fast it runs now: hosted Macs of one kind take 1 to 2.5 times as long for the same tests.
# A slow probe with little else running means a slow machine; much CPU time of a system process means that process.
# It takes about a second and never fails the job.
# Only for finding that cause: delete it and its two steps in `pipeline.yml` once it is known.
echo "$(sysctl -n hw.model machdep.cpu.brand_string hw.ncpu hw.memsize 2>/dev/null | tr '\n' ' ')load$(sysctl -n vm.loadavg) swap $(sysctl -n vm.swapusage)"
perl -MTime::HiRes=time -e '
  my @ms;
  for (1 .. 3) { my ($t, $x) = (time, 0); $x = ($x * 31 + $_) % 1000003 for 1 .. 2_000_000; push @ms, sprintf("%.0f", (time - $t) * 1000) }
  print "single-core probe (ms): @ms\n"' || true
echo "Most CPU time since it started (time, % now, program):"
ps -Ao time=,pcpu=,comm= | sort -t: -k1,1nr -k2,2nr | head -8 || true
