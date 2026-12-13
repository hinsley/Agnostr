use super::{icon_pixels, Controller, ACTIONS, ICON_SIZE, TITLE};
use ksni::{Icon, Tray, TrayMethods};

struct Indicator(Controller);

impl Tray for Indicator {
    const MENU_ON_ACTIVATE: bool = true;
    fn id(&self) -> String {
        "agnostr-aggregate-host".into()
    }
    fn title(&self) -> String {
        TITLE.into()
    }
    fn icon_pixmap(&self) -> Vec<Icon> {
        let mut data = icon_pixels(false);
        for p in data.chunks_exact_mut(4) {
            p.rotate_right(1); // RGBA -> D-Bus ARGB32, network byte order
        }
        vec![Icon {
            width: ICON_SIZE as i32,
            height: ICON_SIZE as i32,
            data,
        }]
    }
    fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
        use ksni::menu::{MenuItem, StandardItem};
        let mut items = vec![
            StandardItem {
                label: TITLE.into(),
                enabled: false,
                ..Default::default()
            }
            .into(),
            MenuItem::Separator,
        ];
        for &(action, label) in ACTIONS {
            items.push(
                StandardItem {
                    label: label.into(),
                    activate: Box::new(move |this: &mut Self| this.0.activate(action)),
                    ..Default::default()
                }
                .into(),
            );
        }
        items
    }
}

pub(super) async fn show(controller: Controller) {
    // The tray can register later if the desktop's watcher has not started
    // yet. No GUI toolkit or X11 connection is needed (Wayland works too).
    let registration = Indicator(controller).assume_sni_available(true).spawn();
    match tokio::time::timeout(std::time::Duration::from_secs(5), registration).await {
        Ok(Ok(handle)) => {
            tracing::info!("Aggregate Host tray registered on the desktop session bus");
            let _handle = handle;
            std::future::pending::<()>().await;
        }
        Ok(Err(err)) => tracing::warn!(%err, "Linux tray unavailable; hosting without a tray"),
        Err(_) => tracing::warn!("Linux tray timed out; hosting without a tray"),
    }
}
