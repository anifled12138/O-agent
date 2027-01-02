# Run with PowerShell 7 from the repository root. Download only, never execute.
Set-Location (Resolve-Path "$PSScriptRoot/../..")
$ErrorActionPreference='Stop'
foreach($repo in @('anthropics/skills','openai/skills')){
$rev=if($repo.StartsWith('openai')){'49f948faa9258a0c61caceaf225e179651397431'}else{'719bc4d770751e89b8937629f83a2f87bcdef070'}
$res=Invoke-RestMethod "https://api.github.com/repos/$repo/git/trees/${rev}?recursive=1"
foreach($f in $res.tree){
if($f.type -ne 'blob' -or $f.path -notmatch '^skills/(?:\.curated/)?(skill-creator|jupyter-notebook|chatgpt-apps)/(.+)$'){continue}
$file=".cache/skill-samples/"+$Matches[1]+'/'+$Matches[2]
if($file.Contains('..') -or $f.size -gt 500000){continue}
New-Item -ItemType Directory -Force -Path (Split-Path $file)|Out-Null
if(!(Test-Path $file)){Invoke-WebRequest "https://raw.githubusercontent.com/$repo/$rev/$($f.path)" -OutFile $file -MaximumRetryCount 2}
if((git hash-object --no-filters $file) -ne $f.sha){throw $file}
}
}
(Get-ChildItem -Recurse -File .cache/skill-samples).Count
