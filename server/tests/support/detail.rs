// Construct archived frames independently of the server's write policy.
pub fn frame(payload: &str, text: &str) -> Vec<u8> {
    let mut pair = payload.as_bytes().to_vec();
    pair.extend_from_slice(text.as_bytes());
    pair.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    let mut compressor = zstd::bulk::Compressor::new(3).unwrap();
    compressor.include_checksum(true).unwrap();
    let mut packed = vec![1];
    packed.extend(compressor.compress(&pair).unwrap());
    packed
}
