#define AppName "MirroWeb Host"
#define AppVersion "0.6.0"
#define AppPublisher "MirroWeb"
#define AppExeName "mirroweb-host.exe"

[Setup]
AppId={{B6C4D7F1-8A4C-4E7E-9B3C-2D7E4F0A51C8}}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={localappdata}\Programs\MirroWeb
DefaultGroupName=MirroWeb
OutputBaseFilename=MirroWeb-Host-Setup-x64
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
UninstallDisplayIcon={app}\{#AppExeName}

[Files]
Source: "..\..\desktop-agent\target\release\mirroweb-host.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\desktop-agent\windows-driver\out\MirroWebDisplayControl.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\desktop-agent\windows-driver\out\MirroWebDisplayDriver\*"; DestDir: "{app}\driver"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\..\desktop-agent\README.md"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\MirroWeb Host"; Filename: "{app}\{#AppExeName}"
Name: "{autodesktop}\MirroWeb Host"; Filename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts:";

[Run]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoLogo -NoProfile -File ""{app}\driver\Install-MirroWebDriver.ps1"""; Description: "Install MirroWeb virtual display driver"; Flags: postinstall skipifsilent waituntilterminated
Filename: "{app}\{#AppExeName}"; Description: "Launch MirroWeb Host"; Flags: postinstall nowait skipifsilent
