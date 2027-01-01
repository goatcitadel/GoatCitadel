#Requires -Version 5.1

# Installed images and state directories have protected ACLs. Get-Acl and
# GetKernelObjectSecurity can disagree on inherited flags under a temp root.
# Copy the existing rights into explicit entries on the test objects only.
function Protect-BrokerFixtureAcl([string]$Path) {
  $acl = Get-Acl -LiteralPath $Path
  $acl.SetAccessRuleProtection($true, $true)
  Set-Acl -LiteralPath $Path -AclObject $acl
}
