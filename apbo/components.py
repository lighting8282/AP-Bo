from worlds.LauncherComponents import Component, Type, components, icon_paths, launch

from .data import GAME_NAME


def run_client(*args: str) -> None:
    from .client.launch import launch_bo_client

    launch(launch_bo_client, name=f"{GAME_NAME} Client", args=args)


# The website's docs/assets/logo.svg at 256 px. "ap:" is how the launcher reads
# a picture out of an installed .apworld.
ICON = "apbo"
icon_paths[ICON] = f"ap:{__package__}/client/assets/icon.png"

components.append(
    Component(
        f"{GAME_NAME} Client",
        func=run_client,
        game_name=GAME_NAME,
        icon=ICON,
        component_type=Type.CLIENT,
        supports_uri=True,
    )
)
