use crate::models::LocalPcInfo;
use std::net::UdpSocket;
pub fn normalize_mac(input: &str) -> Result<String, String> {
    let s = input.trim().replace('-', ":").to_uppercase();
    if s.len() != 17 || s.split(':').count() != 6 || s.split(':').any(|p| p.len() != 2 || u8::from_str_radix(p, 16).is_err()) {
        return Err("MAC must contain six hexadecimal octets".into());
    }
    Ok(s)
}
pub fn magic_packet(mac: &str) -> Result<[u8; 102], String> {
    let normalized = normalize_mac(mac)?;
    let bytes: Vec<u8> = normalized.split(':').map(|s| u8::from_str_radix(s, 16).unwrap()).collect();
    let mut packet = [255u8; 102];
    for chunk in packet[6..].chunks_mut(6) {
        chunk.copy_from_slice(&bytes);
    }
    Ok(packet)
}
pub fn wake(mac: &str) -> Result<(), String> {
    let packet = magic_packet(mac)?;
    let socket = UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
    socket.set_broadcast(true).map_err(|e| e.to_string())?;
    socket.send_to(&packet, "255.255.255.255:9").map_err(|e| e.to_string())?;
    Ok(())
}
pub fn detect() -> Result<LocalPcInfo, String> {
    use windows::Win32::{
        NetworkManagement::{IpHelper::*, Ndis::IfOperStatusUp},
        Networking::WinSock::AF_INET,
    };
    let mut size = 15000u32;
    loop {
        // u64 storage provides the alignment required by IP_ADAPTER_ADDRESSES_LH.
        let mut buffer = vec![0u64; (size as usize).div_ceil(8)];
        let ptr = buffer.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
        let result = unsafe { GetAdaptersAddresses(AF_INET.0 as u32, GAA_FLAG_INCLUDE_GATEWAYS, None, Some(ptr), &mut size) };
        if result == 111 {
            continue;
        }
        if result != 0 {
            return Err(format!("GetAdaptersAddresses failed: {result}"));
        }
        let mut current = ptr;
        let mut candidates = vec![];
        while !current.is_null() {
            let a = unsafe { &*current };
            if a.OperStatus == IfOperStatusUp
                && a.PhysicalAddressLength == 6
                && [6, 71].contains(&a.IfType)
                && !a.FirstUnicastAddress.is_null()
            {
                candidates.push((a.FirstGatewayAddress.is_null(), a.Ipv4Metric, a.PhysicalAddress[..6].to_vec(), a.IfType == 71));
            }
            current = a.Next;
        }
        candidates.sort_by_key(|v| (v.0, v.1));
        let (_, _, mac, wifi) = candidates.first().ok_or("No active Ethernet/Wi-Fi adapter found")?;
        return Ok(LocalPcInfo {
            hostname: std::env::var("COMPUTERNAME").unwrap_or("Windows PC".into()),
            mac_address: mac.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":"),
            connection_type: if *wifi { "wifi" } else { "ethernet" }.into(),
        });
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mac_normalization() {
        assert_eq!(normalize_mac("aa-bb-cc-dd-ee-ff").unwrap(), "AA:BB:CC:DD:EE:FF");
        for s in ["", "GG:00:00:00:00:00", "0:00:00:00:00:00"] {
            assert!(normalize_mac(s).is_err());
        }
    }
    #[test]
    fn packet_layout() {
        let p = magic_packet("01:23:45:67:89:AB").unwrap();
        assert_eq!(p.len(), 102);
        assert_eq!(&p[..6], &[255; 6]);
        for chunk in p[6..].chunks(6) {
            assert_eq!(chunk, &[1, 35, 69, 103, 137, 171]);
        }
    }
}
