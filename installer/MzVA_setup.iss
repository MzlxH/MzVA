; MzVA 安装包脚本（Inno Setup 6）
; 生成可安装到任意 Windows 电脑的 setup.exe

#define MyAppName "MzVA"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "MzlxH"
#define MyAppExeName "MzVA.exe"
#define MyAppId "{{F2C8A1D4-6E5B-4A3F-9C21-7D0E8B4A1F63}"

[Setup]
; 应用唯一标识（GUID），升级/卸载依赖它
AppId={#MyAppId}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppCopyright=Copyright © 2026 {#MyAppPublisher}
DefaultDirName={autopf}\MzVA
; 不沿用旧安装路径，始终用标准默认位置，避免测试残留导致路径异常
UsePreviousAppDir=no
DefaultGroupName={#MyAppName}
AllowNoIcons=yes
; 确保显示「选择安装位置」页面
DisableDirPage=no
; 去掉「欢迎使用安装向导」页，直接进入「安装选项」
DisableWelcomePage=yes
; 输出安装包到 installer\Output 目录（相对本脚本所在目录）
OutputDir=Output
OutputBaseFilename=MzVA_setup_v{#MyAppVersion}
; 安装程序图标（用品牌 ico）
SetupIconFile=..\brand\icon.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName} {#MyAppVersion}
; 压缩
Compression=lzma2/max
SolidCompression=yes
; 权限：默认标准用户（当前用户）；权限选择改由向导内嵌页面完成（见 [Code]）
; 不用 dialog —— 那会弹出独立的"选择安装模式"对话框（旧样式）
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=commandline
; 让卸载程序记录版本
VersionInfoVersion={#MyAppVersion}
VersionInfoCompany={#MyAppPublisher}
VersionInfoDescription={#MyAppName} 安装程序
VersionInfoProductName={#MyAppName}
VersionInfoProductVersion={#MyAppVersion}

[Languages]
; 仅保留中文：单语言时安装程序不显示「选择安装语言」对话框，直接进入向导
Name: "cn"; MessagesFile: "ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
; 整目录打包：构建产物 D:\APP\MzVideo 下所有文件（含子目录）
Source: "..\dist\MzVA\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

; 注意：用户数据（下载目录、%APPDATA%\MzVideo 配置与历史）不随卸载删除，避免误删个人文件
; 说明：构建产物默认在仓库根的 dist/MzVA，运行 build.mjs 后此脚本可直接编译安装包

[Code]
var
  InstallModePage: TInputOptionWizardPage;
  AllUsers: Boolean;

procedure ExitProcess(uExitCode: UINT); external 'ExitProcess@kernel32.dll stdcall';

// 仅当提权重启实例（带自定义 /MODE=all）时跳过选择页；
// 不能用 ALLUSERS/CURRENTUSER 判断——Inno Setup 启动时会默认注入其一，导致首屏也被跳过。
function IsRestartedAllUsers(): Boolean;
begin
  Result := Uppercase(ExpandConstant('{param:MODE|}')) = 'ALL';
end;

procedure InitializeWizard;
begin
  // 与 VideDown 一致的向导内嵌页面：标题 + 副标题 + 两个单选按钮
  InstallModePage := CreateInputOptionPage(wpWelcome,
    '安装选项', '为哪位用户安装该应用？',
    '仅为当前用户进行全新安装。', False, False);
  InstallModePage.Add('为使用这台电脑的任何人安装（所有用户）');
  InstallModePage.Add('仅为我安装 (' + ExpandConstant('{username}') + ')');
  // 默认选中「仅为我安装」
  InstallModePage.Values[1] := True;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  if PageID = InstallModePage.ID then
    Result := IsRestartedAllUsers();  // 提权重启后不再询问
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  ResultCode: Integer;
begin
  Result := True;
  if CurPageID = InstallModePage.ID then
  begin
    AllUsers := InstallModePage.Values[0];
    if AllUsers and not IsAdmin() then
    begin
      // 选择「所有用户」且当前非管理员：以管理员身份重启安装并带 /ALLUSERS 跳过询问
      if ShellExec('runas', ExpandConstant('{srcexe}'), '/ALLUSERS /MODE=all', '',
                   SW_SHOWNORMAL, ewNoWait, ResultCode) then
        ExitProcess(0);
    end;
  end;
end;
