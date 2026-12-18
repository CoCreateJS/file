module.exports = {
    "organizationId": "",
    "key": "",
    "host": "",
    "sources": [
        {
            "array": "files",
            "object": {
                "name": "index.html",
                "path": "/docs/file/",
                "pathname": "/docs/file/index.html",
                "src": "{{./docs/index.html}}",
                "host": [
                    "*"
                ],
                "directory": "file",
                "content-type": "{{content-type}}",
                "public": "true"
            }
        }
    ]
};