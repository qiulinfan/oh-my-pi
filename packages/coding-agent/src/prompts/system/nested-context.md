{% for item in files %}
<system-reminder reason="directory-rules" path="{{ item.path }}">
{% if item.omitted %}
Context file for {{ item.dir }} not attached: this tool batch's context-file budget is spent. MUST read {{ item.path }} before changing files in that directory.
{% else %}
Context file for {{ item.dir }}, attached because a tool reached that directory. MUST follow it for files there; it overrides rules from higher directories.

{{ item.content }}
{% if item.truncated %}

[Truncated: showing the first {{ item.shownChars }} of {{ item.totalChars }} characters. Read {{ item.path }} for the rest.]
{% endif %}
{% endif %}
</system-reminder>
{% endfor %}
