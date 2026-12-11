use super::{icon_pixels, supervise, Controller, LocalControl, ACTIONS, ICON_SIZE, TITLE};
use crate::config::HostConfig;
use anyhow::Result;
use std::path::PathBuf;
use tao::event::{Event, StartCause};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::run_return::EventLoopExtRunReturn;
use tokio::sync::mpsc;
use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, TrayIconBuilder};

enum UiEvent {
    Menu(MenuEvent),
    HostEnded,
}

pub(super) async fn show(
    controller: Controller,
    cfg: HostConfig,
    path: PathBuf,
    rx: mpsc::Receiver<LocalControl>,
) -> Result<()> {
    // AppKit and the Windows notification area require the UI loop on main.
    let Ok(mut events) =
        std::panic::catch_unwind(|| EventLoopBuilder::<UiEvent>::with_user_event().build())
    else {
        tracing::warn!("Native tray unavailable; hosting without a tray");
        return supervise(cfg, &path, rx).await;
    };
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
        events.set_activation_policy(ActivationPolicy::Accessory);
    }
    let proxy = events.create_proxy();
    let menu_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |event| {
        let _ = menu_proxy.send_event(UiEvent::Menu(event));
    })));
    let daemon = tokio::spawn(async move {
        let result = supervise(cfg, &path, rx).await;
        let _ = proxy.send_event(UiEvent::HostEnded);
        result
    });

    let mut native = None;
    let mut ids = Vec::new();
    events.run_return(|event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {
                let outcome = (|| -> Result<_> {
                    let menu = Menu::new();
                    menu.append(&MenuItem::new(TITLE, false, None))?;
                    menu.append(&PredefinedMenuItem::separator())?;
                    for (action, label) in ACTIONS {
                        let item = MenuItem::new(label, true, None);
                        menu.append(&item)?;
                        ids.push((item.id().clone(), action));
                    }
                    let mac = cfg!(target_os = "macos");
                    let icon =
                        Icon::from_rgba(icon_pixels(mac), ICON_SIZE as u32, ICON_SIZE as u32)?;
                    let builder = TrayIconBuilder::new();
                    let builder = if mac {
                        builder.with_icon_templated(icon)
                    } else {
                        builder.with_icon(icon)
                    };
                    Ok(builder
                        .with_tooltip(TITLE)
                        .with_menu(Box::new(menu))
                        .with_menu_on_left_click(true)
                        .build()?)
                })();
                match outcome {
                    Ok(icon) => {
                        tracing::info!("Aggregate Host system tray is ready");
                        native = Some(icon);
                    }
                    Err(err) => tracing::warn!(%err, "Tray unavailable; hosting without a tray"),
                }
            }
            Event::UserEvent(UiEvent::Menu(event)) => {
                if let Some((_, action)) = ids.iter().find(|(id, _)| id == &event.id) {
                    controller.activate(*action);
                }
            }
            Event::UserEvent(UiEvent::HostEnded) => *flow = ControlFlow::Exit,
            _ => (),
        }
    });
    drop(native);
    // If the platform ended only its tray loop, the daemon still serves.
    daemon.await?
}
