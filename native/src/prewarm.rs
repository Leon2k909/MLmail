//! Starts the graphics driver while GPUI is still setting up.
//!
//! GPUI's Windows backend sets up DirectWrite, OLE and its platform window,
//! and only then creates its Direct3D device. Creating the first device in a
//! process loads and starts the graphics driver, which takes about 170 ms on
//! an RTX 5070 and is the longest step before the window can open. Creating a
//! throwaway device on another thread as soon as the process starts does that
//! work alongside GPUI's other setup, so GPUI's own device comes up quickly.

use std::sync::mpsc::{Sender, channel};
use std::thread;

use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION, D3D11CreateDevice, ID3D11Device,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory2, DXGI_CREATE_FACTORY_FLAGS, IDXGIAdapter1, IDXGIFactory6,
};
use windows::core::Interface;

/// Keeps the throwaway device, and so the driver, loaded until GPUI has its
/// own. Drop it then: the device costs memory for as long as it lives.
pub struct DriverWarmup {
    _release: Sender<()>,
}

pub fn start() -> DriverWarmup {
    let (release, released) = channel::<()>();
    // Only a head start: if the thread can't start, GPUI does the work itself.
    let _ = thread::Builder::new()
        .name("driver-warmup".into())
        .spawn(move || {
            // A COM object, so it's released on the thread that made it.
            let device = first_device();
            let _ = released.recv();
            drop(device);
        });
    DriverWarmup { _release: release }
}

/// The device GPUI creates: the first adapter, with the same flags and levels.
fn first_device() -> Option<ID3D11Device> {
    unsafe {
        let factory: IDXGIFactory6 = CreateDXGIFactory2(DXGI_CREATE_FACTORY_FLAGS(0)).ok()?;
        let adapter: IDXGIAdapter1 = factory.EnumAdapters(0).ok()?.cast().ok()?;
        let mut device = None;
        D3D11CreateDevice(
            &adapter,
            D3D_DRIVER_TYPE_UNKNOWN,
            Default::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            Some(&[D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1]),
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )
        .ok()?;
        device
    }
}
