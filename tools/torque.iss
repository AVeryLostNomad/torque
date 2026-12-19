[Setup]
AppId=dev.trytorque.desktop
AppName=Torque
AppVersion={#AppVersion}
VersionInfoVersion={#AppVersion}.0
AppPublisher=Torque
AppPublisherURL=https://trytorque.dev
AppUpdatesURL=https://trytorque.dev/download
DefaultDirName={localappdata}\Programs\Torque
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
DisableProgramGroupPage=yes
UninstallDisplayIcon={app}\Torque.exe
SetupIconFile=..\assets\torque.ico
OutputDir=..\dist
OutputBaseFilename=Torque-Windows-x64-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Files]
Source: "..\dist\Torque\Torque.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\dist\Torque\torque-engine.exe"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\Torque"; Filename: "{app}\Torque.exe"; WorkingDir: "{app}"

[Run]
Filename: "{app}\Torque.exe"; Description: "Open Torque"; Flags: nowait postinstall skipifsilent
