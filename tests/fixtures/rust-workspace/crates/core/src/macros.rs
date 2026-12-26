use crate::store::{deep as dive, Store};

pub fn check() -> bool {
    true
}
pub fn code() -> u8 {
    1
}
macro_rules! custom {
    ($($body:tt)*) => { const _: fn() = || { let _ = $($body)*; }; };
}
macro_rules! calls_inside {
    () => {
        code()
    };
}
custom!(code());

pub fn known(out: &mut String) -> Result<u8, std::fmt::Error> {
    use std::fmt::Write;
    assert!(check());
    assert_eq!(code(), code());
    debug_assert!(check(), "{}", code());
    let _ = format!("{}", vec![code()].len());
    println!("{}", code());
    eprint!("{}", code());
    write!(out, "{}", code())?;
    writeln!(out, "{}", code())?;
    let _ = dbg!(code());
    let _ = matches!(code(), 1 if check());
    if code() == 9 {
        panic!("{}", code());
    }
    if code() == 8 {
        unreachable!("{}", code());
    }
    Ok(calls_inside!())
}
pub fn unknown(store: &Store) {
    macro_rules! local {
        ($e:expr) => {
            $e
        };
    }
    local!(code());
    local!(store.save());
    dive();
}
#[cfg(any())]
pub fn known_more() -> Result<(), ()> {
    assert_ne!(code(), code());
    debug_assert_eq!(code(), code());
    debug_assert_ne!(code(), code());
    print!("{}", code());
    eprintln!("{}", code());
    todo!("{}", code());
    unimplemented!("{}", code());
    ensure!(check(), "{}", code());
    let _ = anyhow!("{}", code());
    bail!("{}", code());
}
