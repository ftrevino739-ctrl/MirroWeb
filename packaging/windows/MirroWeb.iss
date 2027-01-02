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

[Code]
procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
  HostResultCode: Integer;
  DriverInstaller: String;
  DriverParameters: String;
begin
  if (CurStep <> ssPostInstall) or WizardSilent then
    exit;

  DriverInstaller := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
  DriverParameters := '-NoLogo -NoProfile -File "' +
    ExpandConstant('{app}\driver\Install-MirroWebDriver.ps1') + '"';

  if not Exec(DriverInstaller, DriverParameters, ExpandConstant('{app}'),
    SW_SHOWNORMAL, ewWaitUntilTerminated, ResultCode) then
  begin
    MsgBox('MirroWeb could not start the virtual display driver installer. ' +
      'The Host was not launched. You can retry by running ' +
      'Install-MirroWebDriver.ps1 from the installed driver folder.',
      mbError, MB_OK);
    exit;
  end;

  if ResultCode <> 0 then
  begin
    MsgBox('The MirroWeb virtual display driver was not installed (exit code ' +
      IntToStr(ResultCode) + '). The Host was not launched because an active ' +
      'extended display is required. The application files remain installed.',
      mbInformation, MB_OK);
    exit;
  end;

  if not Exec(ExpandConstant('{app}\{#AppExeName}'), '',
    ExpandConstant('{app}'), SW_SHOWNORMAL, ewNoWait, HostResultCode) then
  begin
    MsgBox('The driver was installed, but MirroWeb Host could not be started. ' +
      'Launch MirroWeb Host from the Start menu.',
      mbError, MB_OK);
  end;
end;
