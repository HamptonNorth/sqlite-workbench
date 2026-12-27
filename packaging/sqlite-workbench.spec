# RPM package for Fedora, openSUSE and others. scripts/package.js fills in the @NAMES@.
# The program is already compiled, and stripping it would break it.
%global debug_package %{nil}
%global __os_install_post %{nil}

Name:     sqlite-workbench
Version:  @VERSION@
Release:  1
Summary:  Query and safely edit SQLite databases
License:  MIT
URL:      https://github.com/HamptonNorth/sqlite-workbench
AutoReqProv: no
Requires: glibc
Recommends: (kdialog or zenity)

%description
A SQL workbench for SQLite files. Read-only unless you ask to edit, and every
change is previewed first and can be undone from a snapshot.
The app window uses Brave, Chrome, Chromium or Edge, so install one of them too.

%install
cp -a @FILES@/. %{buildroot}/

%files
@LIST@
