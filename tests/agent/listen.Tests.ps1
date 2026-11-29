# Pester 3.4: which listen lists count as the tailnet-only fallback. Nothing here starts a process.

$repository = Split-Path (Split-Path $PSScriptRoot)
. (Join-Path $repository "windows\syncthing.ps1")

Describe "a tailnet-only listen list" {
    It "is one tcp address inside 100.64.0.0/10" {
        foreach ($address in @("tcp://100.64.0.1:22001", "tcp://100.100.1.2:22001", "tcp://100.127.255.254:22020")) {
            Test-IsTailnetOnlyListen @($address) | Should Be $true
        }
    }

    It "is one tcp address inside fd7a:115c:a1e0::/48" {
        Test-IsTailnetOnlyListen @("tcp://[fd7a:115c:a1e0::1]:22001") | Should Be $true
        Test-IsTailnetOnlyListen @("tcp://[fd7a:115c:a1e0:ab12:4843:cd96:6258:b240]:22001") | Should Be $true
    }

    It "is the loopback address a node falls back to without a tailnet address" {
        Test-IsTailnetOnlyListen @("tcp://127.0.0.1:22001") | Should Be $true
        Test-IsTailnetOnlyListen @("tcp://[::1]:22001") | Should Be $true
    }

    It "is never an address outside the tailnet ranges and loopback" {
        foreach ($address in @(
            "tcp://0.0.0.0:22001", "tcp://192.168.1.5:22001", "tcp://10.0.0.2:22001", "tcp://100.63.255.255:22001", "tcp://100.128.0.1:22001",
            "tcp://[::]:22001", "tcp://[fd7a:115c:a1e1::1]:22001", "tcp://[fd00::1]:22001", "tcp://storage.example.ts.net:22001",
            "tcp://100.64.1:22001"
        )) {
            Test-IsTailnetOnlyListen @($address) | Should Be $false
        }
    }

    It "is one tcp address with a port, nothing else" {
        Test-IsTailnetOnlyListen @("quic://100.100.1.2:22001") | Should Be $false
        Test-IsTailnetOnlyListen @("tcp://100.100.1.2") | Should Be $false
        Test-IsTailnetOnlyListen @("tcp://100.100.1.2:22001", "quic://100.100.1.2:22001") | Should Be $false
        Test-IsTailnetOnlyListen @() | Should Be $false
        Test-IsTailnetOnlyListen @("default") | Should Be $false
    }

    It "lets a lone LAN address be kept as a profile list" {
        Test-IsKeptProfileListen @("tcp://192.168.1.5:22001") | Should Be $true
        Test-IsKeptProfileListen @("tcp://100.100.1.2:22001") | Should Be $false
    }
}
