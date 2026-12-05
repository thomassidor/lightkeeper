# [APP][Pro] Lightkeeper

![Lightkeeper's five device types](https://raw.githubusercontent.com/thomassidor/lightkeeper/main/docs/community/images/devices.png)

Use this thread for questions, bugs and ideas.

**Lightkeeper makes your lights and remotes smarter, without you building any Flows.**

[App Store](https://homey.app/a/com.thomassidor.lightkeeper/) · [GitHub](https://github.com/thomassidor/lightkeeper) · [FAQ](https://github.com/thomassidor/lightkeeper/blob/main/FAQ.md) · [Issues](https://github.com/thomassidor/lightkeeper/issues)

**Version 1.1.2.** Updates won't break a device you've set up. Only a major version could, and it would say so.

### Five device types

- **Light Remote**: makes any paired remote, switch or dial control the lights you choose.
- **Light schedule**: turns lights on and off at set times, with an optional colour and brightness.
- **Circadian light**: shifts colour warmth through the day, following your sunrise and sunset.
- **Colour Curve Light**: lets you draw your own day with up to 8 points of colour and brightness.
- **Room-sensing Light**: sets brightness from a light sensor or from how high the sun is.

[grid]
![Light Remote: what each button does](https://raw.githubusercontent.com/thomassidor/lightkeeper/main/docs/community/images/screen-controller-buttons.png)
![Light schedule: when the lights are on](https://raw.githubusercontent.com/thomassidor/lightkeeper/main/docs/community/images/screen-schedule-blocks.png)
![Circadian light: colour through the day](https://raw.githubusercontent.com/thomassidor/lightkeeper/main/docs/community/images/screen-circadian-day.png)
![Colour Curve Light: your own day](https://raw.githubusercontent.com/thomassidor/lightkeeper/main/docs/community/images/screen-curve-curve.png)
![Room-sensing Light: the sensor's last week](https://raw.githubusercontent.com/thomassidor/lightkeeper/main/docs/community/images/screen-daylight-response.png)
[/grid]

Every setup has a **Test** button. For your own Flows there are tags for each device's values, a **Set lights the Lightkeeper way** card and an **It is dark enough** condition.

### Requirements

Homey Pro (2023) or newer, firmware 12.9.0 or newer. A Personal API Key (Flow permissions) is needed only for Light Remotes and schedules. Nothing leaves your Homey.

### Reporting a problem

Please give the device type, the lamp or remote, what happened, and what **Settings → Apps → Lightkeeper** shows.

*Built with AI (Claude). Tested by me on real hardware.*
