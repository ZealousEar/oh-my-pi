<system-notice>
Background {{type}} job {{jobId}}{% if label %} ({{label}}){% endif %} has reported no progress for {{sinceProgressSec}}s. Running {{elapsedSec}}s; {% if timeoutSec %}times out after {{timeoutSec}}s{% else %}no timeout{% endif %}. This warning is sent once.
{% if lastOutput %}Last output:
```
{{lastOutput}}
```
{% endif %}Inspect its status/output once (`read proc://{{jobId}}`; `local://N.log` for spilled output). If it is waiting on input or stuck, stop it now with `write proc://{{jobId}}/kill` (omit `content`) rather than waiting on it.
</system-notice>
