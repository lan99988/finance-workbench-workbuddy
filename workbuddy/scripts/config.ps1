param([ValidateSet('Protect','Unprotect')][string]$Mode,[Parameter(Mandatory=$true)][string]$ConfigPath)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding=New-Object System.Text.UTF8Encoding($false)
$stage='initialization'
try {
 Add-Type -AssemblyName System.Security
 $target=[IO.Path]::GetFullPath($ConfigPath)
 $entropy=[Text.Encoding]::UTF8.GetBytes('finance-workbuddy/v1')
 if($Mode -eq 'Protect') {
  if([IO.File]::Exists($target)){throw 'Already exists'}
  $stage='read_input'
  $text=[Console]::In.ReadToEnd()
  if($text.Length -gt 65536){throw 'Too large'}
  $stage='parse_input'
  $null=ConvertFrom-Json $text
  $plain=[Text.Encoding]::UTF8.GetBytes($text)
  $stage='encrypt'
  $cipher=[Security.Cryptography.ProtectedData]::Protect($plain,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
  $stage='write'
  $stream=New-Object IO.FileStream($target,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  try{$stream.Write($cipher,0,$cipher.Length)}finally{$stream.Dispose();[Array]::Clear($plain,0,$plain.Length)}
  $stage='acl'
  $acl=New-Object Security.AccessControl.FileSecurity
  $acl.SetAccessRuleProtection($true,$false)
  $identity=[Security.Principal.WindowsIdentity]::GetCurrent().User
  $rule=New-Object Security.AccessControl.FileSystemAccessRule($identity,'FullControl','Allow')
  $acl.AddAccessRule($rule)
  $stage='set_acl'
  [IO.File]::SetAccessControl($target,$acl)
 } else {
  $stage='decrypt'
  $cipher=[IO.File]::ReadAllBytes($target)
  $plain=[Security.Cryptography.ProtectedData]::Unprotect($cipher,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
  try{[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))}finally{[Array]::Clear($plain,0,$plain.Length)}
 }
}catch{[Console]::Error.WriteLine('protected configuration operation failed: '+$stage);exit 1}
