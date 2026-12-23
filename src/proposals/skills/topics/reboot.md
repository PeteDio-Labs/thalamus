---
when: reboot, boot, restart
---
A service survives a reboot when something starts it at boot: an enabled unit or a container restart policy. A rule set survives a reboot when a unit loads it at boot. A check after a reboot asks the running system, such as a unit's active state or a health URL, and not a config file.
