#!/usr/bin/env python3
"""macOS script requires a tty on stdin. Exercise the Linux invocation using a real local pty."""
import errno
import os
import pty
import sys

if sys.argv[1:] != ["-qfec", 'stty cols 4000 rows 60 2>/dev/null; exec "$HEYCLAUDE_SETUP_CLI" setup-token', "/dev/null"]:
    sys.exit(2)
# On macOS Python 3.9 _copy keeps waiting on stdin after an empty master
# read. Signal the same PTY hangup as Linux, without changing the exit code.
def read_master(fd):
    data = os.read(fd, 1024)
    if not data:
        raise OSError(errno.EIO, "end of pty")
    return data


# Closing the master on termination also hangs up the CLI's controlling terminal.
sys.exit(os.waitstatus_to_exitcode(pty.spawn(["/bin/sh", "-c", sys.argv[2]], master_read=read_master)))
