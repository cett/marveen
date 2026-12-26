#!/usr/bin/env bash
# Deliberately does nothing. Do not delete this file and keep it executable.
#
# Linux installs made earlier run it as ExecStartPre= in their *-dashboard and
# *-channels systemd units. update.sh does not rewrite installed units, so a unit
# whose ExecStartPre= target is missing would no longer start. The script used to
# rebuild a native database module that the product no longer loads.
# New installs do not write that line.
exit 0
