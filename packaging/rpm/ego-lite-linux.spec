Name:           ego-lite-linux
Version:        %{?_ego_version}%{!?_ego_version:0.2.0}
Release:        1%{?dist}
Summary:        Linux host & CLI for ego-browser (Edge/Chrome/Chromium CDP Task Spaces)
License:        MIT
URL:            https://github.com/IFtiger-hu-hub/ego-lite-linux
BuildArch:      noarch
AutoReqProv:    no

Requires:       nodejs >= 22
Recommends:     sqlite3

%description
OSS Linux/WSL host daemon and CLI shim for ego-browser, supporting isolated
Task Spaces over CDP on stock Chromium-family browsers (Microsoft Edge,
Google Chrome, Chromium, Brave, Vivaldi, Opera) and live-safe login-state
profile migration via `ego-browser --import-profile`.

%install
rm -rf %{buildroot}
mkdir -p %{buildroot}/usr/lib/ego-lite-linux
cp -a %{_sourcedir}/payload/. %{buildroot}/usr/lib/ego-lite-linux/

chmod 0755 \
  %{buildroot}/usr/lib/ego-lite-linux/package/ego-linux-host/bin/ego-browser.mjs \
  %{buildroot}/usr/lib/ego-lite-linux/package/ego-linux-host/bin/ego-linux-hostd.mjs

mkdir -p %{buildroot}/usr/bin
ln -sf /usr/lib/ego-lite-linux/package/ego-linux-host/bin/ego-browser.mjs \
  %{buildroot}/usr/bin/ego-browser
ln -sf /usr/lib/ego-lite-linux/package/ego-linux-host/bin/ego-linux-hostd.mjs \
  %{buildroot}/usr/bin/ego-linux-hostd

mkdir -p %{buildroot}%{_defaultlicensedir}/%{name}
mkdir -p %{buildroot}%{_docdir}/%{name}
cp -a %{_sourcedir}/payload/LICENSE %{buildroot}%{_defaultlicensedir}/%{name}/LICENSE
cp -a %{_sourcedir}/payload/README.md %{buildroot}%{_docdir}/%{name}/README.md

%files
%license %{_defaultlicensedir}/%{name}/LICENSE
%doc %{_docdir}/%{name}/README.md
/usr/bin/ego-browser
/usr/bin/ego-linux-hostd
/usr/lib/ego-lite-linux
