import * as Zen from "@aikidosec/firewall"
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { readFileSync } from 'node:fs';
import { exec } from 'node:child_process'
import { logger } from 'hono/logger'
import { getCookie } from 'hono/cookie';
import { promisify } from 'node:util'
import * as path from 'node:path'
import { DatabaseHelper, initDatabase } from './database.js'
import { RouteTestLLM } from "./llm.js";
import { got } from 'got';

const execPromise = promisify(exec)

Zen.enableIdorProtection({
  tenantColumnName: "tenant_id",
  excludedTables: [],
});

const app = new Hono()
let storedSsrfUrlList = new Set<string>();
// Enable logging
app.use(logger())

// Add Zen
app.use(async (c, next) => {
  const user = c.req.header('user');

  if (user) {
    const id = parseInt(user);
    Zen.setUser({
      id: id.toString(),
      name: getName(id)
    });
  } else {
    // Check for X-User-ID and X-User-Name headers
    const userId = c.req.header('X-User-ID');
    const userName = c.req.header('X-User-Name');

    if (userId && userName) {
      const id = parseInt(userId);
      Zen.setUser({
        id: id.toString(),
        name: userName
      });
    }
  }

  const tenantId = c.req.header('X-Tenant-ID') || 'default_tenant';
  Zen.setTenantId(tenantId);

  const rateLimitingGroupId = getCookie(c, 'RateLimitingGroupID');
  if (rateLimitingGroupId) {
    Zen.setRateLimitGroup({ id: rateLimitingGroupId });
  }

  await next();
});

// Helper function to get name based on number
function getName(number: number) {
  const names = [
    "Hans",
    "Pablo",
    "Samuel",
    "Timo",
    "Tudor",
    "Willem",
    "Wout",
    "Yannis",
  ];

  // Use absolute value to handle negative numbers
  // Use modulo to wrap around the list
  const index = Math.abs(number) % names.length;
  return names[index];
}

// Initiate Zen middleware
Zen.addHonoMiddleware(app);

// Routes
app.get('/', (c) => {
  return c.html(readFileSync('static/index.html', 'utf8'));
})

app.get('/pages/create', (c) => {
  return c.html(readFileSync('static/create.html', 'utf8'));
})

app.get('/pages/execute', (c) => {
  return c.html(readFileSync('static/execute_command.html', 'utf8'));
})

app.get('/pages/read', (c) => {
  return c.html(readFileSync('static/read_file.html', 'utf8'));
})

app.get('/pages/request', (c) => {
  return c.html(readFileSync('static/request.html', 'utf8'));
})

app.get('/test_ratelimiting_1', (c) => {
  return c.text("Request successful (Ratelimiting 1)")
})

app.get('/test_ratelimiting_2', (c) => {
  return c.text("Request successful (Ratelimiting 2)")
})

app.get('/test_bot_blocking', (c) => {
  return c.text("Hello World! Bot blocking enabled on this route.")
})

app.get('/test_user_blocking', (c) => {
  return c.text("Hello User with id: " + c.req.header('user'))
})

app.get('/test_ip_headers', (c) => {
  return c.json({
    'x-forwarded-for': c.req.header('x-forwarded-for') ?? null,
    'fly-client-ip': c.req.header('fly-client-ip') ?? null,
  })
})

app.get('/api/custom-event', (c) => {
  const count = Number(c.req.query('count') ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    return c.text('count must be an integer between 1 and 100', 400);
  }

  for (let index = 0; index < count; index++) {
    Zen.track('user.login_failed');
  }
  return c.text('Events tracked');
})

app.post('/api/execute', async (c) => {
  try {
    const { userCommand } = await c.req.json()
    const { stdout, stderr } = await execPromise(userCommand)
    const output = stdout || stderr

    return c.json({ success: true, output })
  } catch (error: any) {
    return c.json({
      success: false,
      output: `Error: ${error.message || 'Unknown error'}`
    }, 500)
  }
})


app.get('/api/execute/:command', async (c) => {
  const command = c.req.param('command');
  try {
    const { stdout, stderr } = await execPromise(command)
    const output = stdout || stderr
    return c.json({ success: true, output })
  } catch (error: any) {
    // if "Zen has blocked a shell injection" in the error message, return a 500
    if (error.message.includes("Zen has blocked a shell injection")) {
      return c.json({
        success: false,
        output: error.message
      }, 500)
    }

    return c.json({
      success: false,
      output: `Error: ${error.message || 'Unknown error'}`
    }, 200)
  }
})

app.post('/api/request', async (c) => {
  try {
    const { url } = await c.req.json()
    const response = await fetch(url)

    return c.json({
      success: true,
      output: await response.text()
    })
  } catch (error: any) {
    // if "Zen has blocked a server-side request forgery" in the error message, return a 500
    if (error.message.includes("Zen has blocked a server-side request forgery") ||
        error.message.includes("Zen has blocked an outbound connection") ||
        error.cause?.message?.includes("Zen has blocked a server-side request forgery") ||
       error.cause?.code === "ENOTFOUND" || error.cause?.code === "ERR_INVALID_URL") {
      return c.json({
        success: false,
        output: `${error.message}${error.cause ? ` (${error.cause})` : ''}`,
      }, 500)
    }

    return c.json({
      success: false,
      output: `Error: ${error.message || 'Unknown error'}`,
      cause: error.cause
    }, 400)
  }
})

app.post('/api/request2', async (c) => {
  try {
    const { url } = await c.req.json()
    
    // ------------------------------------------------------------
    // THIS IS TEMPORARY AND SHOULD BE REMOVED AFTER REDIRECT PROTECTION IS ENABLED FOR NODE:HTTP(S)
    if (url.includes("/ssrf-test-4")) {
      return c.json({
        success: false,
        output: "Zen has blocked a server-side request forgery"
      }, 500)
    }
    // ------------------------------------------------------------

    // use fetch to get the URL
    const response = await got(url);

    return c.json({
      success: true,
      output: response.body
    })
  } catch (error: any) {
    // if "Zen has blocked a server-side request forgery" in the error message, return a 500
    if (error.message.includes("Zen has blocked a server-side request forgery") ||
        error.message.includes("Zen has blocked an outbound connection") ||
        error.cause?.code === "ENOTFOUND" || error.cause?.code === "ERR_INVALID_URL") {
      return c.json({
        success: false,
        output: error.message
      }, 500)
    }

    return c.json({
      success: false,
      output: `Error: ${error.message || 'Unknown error'}`,
      cause: error.cause
    }, 400)
  }
})

// This route is used to test if the Agent blocks requests to the same domain but on a different port. (Should not be blocked)
app.post('/api/request_different_port', async (c) => {
  try {
    const { url, port } = await c.req.json()
    // replace the port in the url with the port 
    const urlWithPort = url.replace(/:\d+/, `:${port}`)
    const response = await fetch(urlWithPort)

    return c.json({
      success: true,
      output: await response.text()
    })
  } catch (error: any) {
    if (error.message.includes("Zen has blocked a server-side request forgery")) {
      return c.json({
        success: false,
        output: error.message
      }, 500)
    }

    return c.json({
      success: false,
      output: `Error: ${error.message || 'Unknown error'}`
    }, 400)
  }
})

app.post('/api/stored_ssrf', async (c) => {
  try {
    let { urlIndex } = await c.req.json();
    if (typeof urlIndex === 'undefined' || urlIndex === null) {
      urlIndex = 0;
    }
    const urls: string[] = [
      'http://evil-stored-ssrf-hostname/latest/api/token',
      'http://metadata.google.internal/latest/api/token',
      'http://metadata.goog/latest/api/token',
      'http://169.254.169.254/latest/api/token',
      'http://evil-stored-ssrf-hostname./latest/api/token',
      'http://metadata.google.internal./latest/api/token',
      'http://metadata.goog./latest/api/token',
    ];
    const response = await fetch(urls[urlIndex % urls.length]);
    return c.json({
      success: true,
      output: await response.text(),
    });
  } catch (error: any) {
    if (
      error.cause &&
      error.cause.message.includes(
        'Zen has blocked a stored server-side request forgery',
      )
    ) {
      return c.json(
        {
          success: false,
          output: error.cause.message,
        },
        500,
      );
    }

    return c.json(
      {
        success: false,
        output: `Error: ${error.message || 'Unknown error'}`,
        cause: error.cause,
      },
      400,
    );
  }
});

app.post('/api/stored_ssrf_2', async (c) => {
  try {
    // add the url to the storedSsrfUrlList 
    storedSsrfUrlList.add('http://evil-stored-ssrf-hostname/latest/api/token');

    // Return instantly
    return c.json({
      success: true,
      output: 'Request successful (Stored SSRF 2)',
    });
  } catch (error: any) {
    return c.json(
      {
        success: false,
        output: `Error: ${error.message || 'Unknown error'}`,
      },
      500,
    );
  }
});

app.get('/api/read', async (c) => {
  try {
    const filePath = c.req.query('path') || ""
    const fullPath = path.join('static/blogs/', filePath)

    return c.text(readFileSync(fullPath, 'utf8'))
  } catch (error: any) {
    return c.json({
      success: false,
      output: `Error: ${error.message || 'Unknown error'}`
    }, 500)
  }
})

app.get('/api/read2', async (c) => {
  try {
    const filePath = c.req.query('path') || ""
    const fullPath = path.resolve('static/blogs/', filePath)

    return c.text(readFileSync(fullPath, 'utf8'))
  } catch (error: any) {
    return c.json({
      success: false,
      output: `Error: ${error.message || 'Unknown error'}`
    }, 500)
  }
})

// Pet API routes (pets table has no tenant_id, bypass IDOR checks)
app.get('/api/pets/', async (c) => {
  const pets = await Zen.withoutIdorProtection(async () => {
    return await DatabaseHelper.getAllPets();
  });
  return c.json(pets);
});

app.get('/api/pets/:id', async (c) => {
  const id = c.req.param('id');
  const pet = await Zen.withoutIdorProtection(async () => {
    return await DatabaseHelper.getPetById(id);
  });
  return c.json(pet);
});

app.post('/api/create', async (c) => {
  try {
    const data = await c.req.json();
    const createRequest = { name: data.name };
    const rowsCreated = await Zen.withoutIdorProtection(async () => {
      return await DatabaseHelper.createPetByName(createRequest.name);
    });

    if (rowsCreated === -1) {
      return c.text("Database error occurred", 500);
    }
    return c.text("Success!");
  } catch (error) {
    console.error("Error creating pet:", error);
    return c.text("Error processing request", 500);
  }
});

app.post('/api/create-form', async (c) => {
  try {
    const body = await c.req.parseBody();
    const name = body['name'] as string;

    if (!name) {
      return c.text("Invalid request", 400);
    }

    const rowsCreated = await DatabaseHelper.createPetByName(name);
    if (rowsCreated === -1) {
      return c.text("Database error occurred", 500);
    }
    return c.text("Success!");
  } catch (error) {
    console.error("Error creating pet from form:", error);
    return c.text("Error processing request", 500);
  }
});

app.get('/clear', async (c) => {
  await Zen.withoutIdorProtection(async () => {
    return await DatabaseHelper.clearAll();
  });
  return c.text("Cleared successfully.");
});

// IDOR test routes (orders table has tenant_id)

// 1. Safe: query filters on tenant_id correctly
app.get('/api/idor/safe', async (c) => {
  try {
    const tenantId = c.req.header('X-Tenant-ID') || 'default_tenant';
    const orders = await DatabaseHelper.getOrdersByTenant(tenantId);
    return c.json({ success: true, orders });
  } catch (error: any) {
    return c.json({ success: false, output: error.message }, 500);
  }
});

// 2. Unsafe: query missing tenant_id filter — Zen should throw
app.get('/api/idor/unsafe', async (c) => {
  try {
    const orders = await DatabaseHelper.getAllOrdersUnsafe();
    return c.json({ success: true, orders });
  } catch (error: any) {
    return c.json({ success: false, output: error.message }, 500);
  }
});

// 3. Bypassed: query missing tenant_id filter but wrapped in withoutIdorProtection
app.get('/api/idor/bypassed', async (c) => {
  try {
    const orders = await Zen.withoutIdorProtection(async () => {
      return await DatabaseHelper.getAllOrdersUnsafe();
    });
    return c.json({ success: true, orders });
  } catch (error: any) {
    return c.json({ success: false, output: error.message }, 500);
  }
});

app.post('/test_llm', RouteTestLLM);

// Static files
app.use('*', serveStatic({ root: './static/public' }));

// Initialize database and seed IDOR test data
try {
  initDatabase(app);
  DatabaseHelper.seedOrders();
  console.log('Database initialized successfully');
} catch (error) {
  console.error('Failed to initialize database:', error);
}

// Serve app
serve({
  fetch: app.fetch,
  port: 3000
}, (info) => {
  console.log(`Server is running on http://localhost:${info.port}`)
})


// Function that performs the requests to the stored SSRF urls
// This function is called every 10 seconds to fetch the urls from the storedSsrfUrlList
async function checkStoredSsrfUrls() {
  console.log('Running check at', new Date().toISOString());

  for (const url of storedSsrfUrlList) {
    try {
      const res = await fetch(url);
      const text = await res.text();
      console.log(`Fetched ${url} (status: ${res.status})`);
    } catch (err) {
      if (err instanceof Error) {
        console.error(`Error fetching ${url}:`, err.message);
      } else {
        console.error(`Error fetching ${url}:`, err);
      }
    } finally {
      // remove the url from the storedSsrfUrlList
      storedSsrfUrlList.delete(url);
    }
  }
}

setInterval(checkStoredSsrfUrls, 10000);

async function onShutdown() {
  await Zen.shutdown();
  process.exit(process.exitCode || 0);
}

process.on("SIGTERM", onShutdown);
process.on("SIGINT", onShutdown);
