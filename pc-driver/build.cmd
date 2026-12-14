@echo off
rem 重新编译 mc.exe（需要 Windows 自带的 .NET Framework 4 C# 编译器）
cd /d "%~dp0"
set CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
set WPF=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF
if not exist "%CSC%" (
  echo 找不到 .NET Framework 4 编译器：%CSC%
  exit /b 1
)
"%CSC%" -nologo -platform:x64 -optimize+ -out:mc.exe ^
  -r:"%WPF%\UIAutomationClient.dll" -r:"%WPF%\UIAutomationTypes.dll" ^
  -r:"%WPF%\WindowsBase.dll" -r:System.Drawing.dll ^
  Driver.cs Audio.cs
if errorlevel 1 exit /b 1
echo 已生成 mc.exe
