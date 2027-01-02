(() => {
  const vertexSource = `
    attribute vec2 corner;
    varying vec2 uv;
    void main() {
      uv = vec2((corner.x + 1.0) * 0.5, (1.0 - corner.y) * 0.5);
      gl_Position = vec4(corner, 0.0, 1.0);
    }`;

  const fragmentSource = `
    precision mediump float;
    varying vec2 uv;
    uniform vec2 size;
    uniform vec4 lens;
    uniform float dark;

    vec3 surface(vec2 pixel) {
      vec2 p = pixel / size;
      vec2 sageOffset = (p - vec2(.20, .04)) * vec2(1.7, 1.0);
      float sageWeight = exp(-dot(sageOffset, sageOffset) * 2.8);
      vec2 sandOffset = (p - vec2(.82, .96)) * vec2(1.8, 1.1);
      float sandWeight = exp(-dot(sandOffset, sandOffset) * 2.4);
      float center = (lens.x + lens.z * .5) / size.x;
      float wave = .5 + .5 * sin(p.x * 17.0 - p.y * 5.0 + .6 * sin(p.x * 11.0) - center * 3.0);
      float ripple = wave * wave * wave * wave;
      vec3 base = mix(vec3(.91, .93, .895), vec3(.08, .12, .105), dark);
      vec3 sage = mix(vec3(.63, .79, .69), vec3(.16, .32, .26), dark);
      vec3 sand = mix(vec3(.95, .84, .68), vec3(.32, .27, .19), dark);
      return mix(mix(base, sage, sageWeight * .49), sand, sandWeight * .47) + ripple * mix(.021, .034, dark);
    }

    void main() {
      vec2 pixel = uv * size;
      vec3 color = surface(pixel);
      if (lens.z > 0.0 && lens.w > 0.0) {
        vec2 halfSize = lens.zw * .5;
        float radius = min(halfSize.x, halfSize.y);
        vec2 local = pixel - lens.xy - halfSize;
        vec2 curve = local - clamp(local, -halfSize + radius, halfSize - radius);
        float distanceFromEdge = length(curve) - radius;
        float inside = 1.0 - smoothstep(-1.0, .8, distanceFromEdge);
        if (inside > 0.0) {
          vec2 normal = curve / max(length(curve), .001);
          float rim = smoothstep(-radius * .85, 0.0, distanceFromEdge);
          // A rounded bevel bends the background most just inside the boundary.
          float bevel = smoothstep(-radius * .48, 0.0, distanceFromEdge);
          float bend = bevel * (2.0 - 1.65 * bevel);
          // Tangential ripple adapted from dashersw/liquid-glass-js (liquid-glass-LICENSE.txt).
          vec2 perpendicular = vec2(-normal.y, normal.x);
          float rippleEffect = sin(distanceFromEdge * .68) * 3.5 * bevel;
          vec2 refracted = pixel + normal * bend * min(radius, 26.0)
            + perpendicular * rippleEffect + local * .035;
          vec3 glass = surface(refracted);
          glass.r = surface(refracted + normal * rim * 2.2).r;
          glass.b = surface(refracted - normal * rim * 2.2).b;
          vec3 tint = mix(vec3(1.0, .995, .96), vec3(.30, .43, .36), dark);
          glass = mix(glass, tint, .27 + max(-normal.y, 0.0) * rim * .26);
          vec2 light = vec2(-.6, -.8);
          float shine = pow(abs(dot(normal, light)), 6.0);
          glass = mix(glass, vec3(1.0), shine * bevel * mix(.52, .34, dark));
          color = mix(color, glass, inside);
        }
      }
      gl_FragColor = vec4(color, 1.0);
    }`;

  function makeProgram(gl) {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        gl.deleteProgram(program);
        return null;
      }
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (gl.getProgramParameter(program, gl.LINK_STATUS)) return program;
    gl.deleteProgram(program);
    return null;
  }

  window.mountHonestiGlass = (track, lens) => {
    if (matchMedia('(forced-colors: active)').matches || !window.WebGLRenderingContext) return;
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false, powerPreference: 'low-power' });
    if (!gl) return;
    const program = makeProgram(gl);
    if (!program) return;

    canvas.className = 'glass-optics';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.hidden = true;
    track.prepend(canvas);

    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(program, 'corner');
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    const size = gl.getUniformLocation(program, 'size');
    const capsule = gl.getUniformLocation(program, 'lens');
    const dark = gl.getUniformLocation(program, 'dark');
    let frame = 0;
    let canvasWidth = 0;
    let canvasHeight = 0;
    let canvasScroll = 0;

    function schedule() {
      if (!frame) frame = requestAnimationFrame(draw);
    }

    function draw() {
      frame = 0;
      if (gl.isContextLost()) return;
      const width = track.clientWidth;
      const height = track.clientHeight;
      if (!width || !height) return;
      const scroll = track.scrollLeft;
      const outer = track.getBoundingClientRect();
      const inner = lens.getBoundingClientRect();
      const left = inner.left - outer.left - track.clientLeft;
      const top = inner.top - outer.top - track.clientTop;

      if (width !== canvasWidth || height !== canvasHeight) {
        const ratio = Math.min(devicePixelRatio, 1.5);
        canvas.width = Math.ceil(width * ratio);
        canvas.height = Math.ceil(height * ratio);
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
        canvasWidth = width;
        canvasHeight = height;
        gl.viewport(0, 0, canvas.width, canvas.height);
      }
      if (scroll !== canvasScroll) {
        canvas.style.transform = `translateX(${scroll}px)`;
        canvasScroll = scroll;
      }
      gl.uniform2f(size, width, height);
      gl.uniform4f(capsule, left, top, inner.width, inner.height);
      gl.uniform1f(dark, Number(document.documentElement.dataset.honestiTheme === 'dark'));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (canvas.hidden) {
        canvas.hidden = false;
        track.setAttribute('data-glass-optics', '');
      }

      if (lens.getAnimations?.().some(animation => animation.playState === 'running')) schedule();
    }

    const theme = new MutationObserver(schedule);
    theme.observe(document.documentElement, { attributeFilter: ['data-honesti-theme'] });
    track.addEventListener('scroll', schedule, { passive: true });
    canvas.addEventListener('webglcontextlost', () => {
      canvas.hidden = true;
      track.removeAttribute('data-glass-optics');
    });

    return schedule;
  };
})();
